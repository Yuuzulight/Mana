using System;
using System.Collections.Generic;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Mana.NativeLauncher;
using Xunit;

namespace ManaNativeLauncher.Tests;

public class StreamingReplyPlayerTests
{
    private sealed class WaitingReplyHandler : HttpMessageHandler
    {
        public TaskCompletionSource Entered { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Entered.SetResult();
            await Task.Delay(Timeout.Infinite, cancellationToken);
            throw new InvalidOperationException("The queued reply must be cancelled");
        }
    }

    [Fact]
    public async Task CancellationClosesAQueuedReplyBeforeAnyAudio()
    {
        using var handler = new WaitingReplyHandler();
        using var cancellation = new CancellationTokenSource();
        var player = new StreamingReplyPlayer(new ManaBackendClient(handler),
            _ => throw new InvalidOperationException("Unexpected playback"), _ => { });
        var pending = player.StreamReplyAndPlayAsync("Cancellation check", cancellationToken: cancellation.Token);
        await handler.Entered.Task.WaitAsync(TimeSpan.FromSeconds(2));
        cancellation.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => pending.WaitAsync(TimeSpan.FromSeconds(2)));
    }

    // Routes /reply/stream to the given canned NDJSON and /synthesize to a
    // fake WAV, logging each synthesized sentence's text in call order --
    // reuses FakeHttpMessageHandler from ManaBackendClientTests.cs.
    private static ManaBackendClient BuildFakeClient(string replyStreamNdjson, List<string> synthLog)
    {
        var handler = new FakeHttpMessageHandler(request =>
        {
            var path = request.RequestUri!.AbsolutePath;
            if (path == "/reply/stream")
            {
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(replyStreamNdjson, Encoding.UTF8, "application/x-ndjson"),
                };
            }
            if (path == "/synthesize")
            {
                var body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
                using var document = JsonDocument.Parse(body);
                var emotion = document.RootElement.TryGetProperty("emotion", out var e) && e.ValueKind == JsonValueKind.String ? $"|{e.GetString()}" : "";
                var character = document.RootElement.TryGetProperty("character", out var c) && c.ValueKind == JsonValueKind.String ? $"@{c.GetString()}" : "";
                synthLog.Add($"synth:{document.RootElement.GetProperty("text").GetString()}{emotion}{character}");
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new ByteArrayContent(new byte[] { 1, 2, 3 }),
                };
            }
            throw new InvalidOperationException($"unexpected request to {path}");
        });
        return new ManaBackendClient(handler);
    }

    [Fact]
    public async Task StreamReplyAndPlayAsync_PlaysSentencesInOrderAndReportsUnchanged()
    {
        const string ndjson =
            "{\"type\":\"sentence\",\"text\":\"Hello there.\"}\n" +
            "{\"type\":\"sentence\",\"text\":\"How can I help?\"}\n" +
            "{\"type\":\"final\",\"reply\":\"Hello there. How can I help?\",\"changed\":false}\n";
        var synthLog = new List<string>();
        var playLog = new List<string>();
        var talkingStates = new List<bool>();
        var client = BuildFakeClient(ndjson, synthLog);

        var player = new StreamingReplyPlayer(
            client,
            audio =>
            {
                playLog.Add($"play:{audio.Length}bytes");
                return Task.FromResult(true);
            },
            talking => talkingStates.Add(talking));

        var (reply, changed, expression, interrupted, pending) = await player.StreamReplyAndPlayAsync("hi");

        Assert.Equal("Hello there. How can I help?", reply);
        Assert.False(changed);
        Assert.Null(expression);
        Assert.False(interrupted);
        Assert.Empty(pending);
        Assert.Equal(new[] { "synth:Hello there.", "synth:How can I help?" }, synthLog);
        Assert.Equal(2, playLog.Count);
        Assert.Equal(new[] { true, false }, talkingStates);
    }

    private sealed class GatedPcm : MemoryStream
    {
        public TaskCompletionSource Finish { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            if (Position == 0)
            {
                buffer.Span[0] = 42;
                buffer.Span[1] = 0;
                Position = 2;
                return 2;
            }
            await Finish.Task.WaitAsync(cancellationToken);
            return 0;
        }
    }

    [Fact]
    public async Task StreamedPcmReachesPlaybackBeforeSynthesisEnds()
    {
        using var pcm = new GatedPcm();
        using var handler = new FakeHttpMessageHandler(request =>
        {
            if (request.RequestUri!.AbsolutePath == "/reply/stream")
            {
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("{\"type\":\"sentence\",\"text\":\"Hello.\"}\n" +
                        "{\"type\":\"final\",\"reply\":\"Hello.\"}\n"),
                };
            }
            using var payload = JsonDocument.Parse(request.Content!.ReadAsStringAsync().GetAwaiter().GetResult());
            Assert.True(payload.RootElement.GetProperty("stream").GetBoolean());
            var response = new HttpResponseMessage(HttpStatusCode.OK) { Content = new StreamContent(pcm) };
            response.Content.Headers.ContentType = new("audio/pcm");
            response.Headers.Add("X-Mana-Sample-Rate", "44100");
            return response;
        });
        var firstAudio = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var player = new StreamingReplyPlayer(new ManaBackendClient(handler),
            _ => throw new InvalidOperationException("Expected PCM playback"), _ => { },
            playPcmAsync: async (stream, rate, token) =>
            {
                Assert.Equal(44100, rate);
                var bytes = new byte[2];
                Assert.Equal(2, await stream.ReadAsync(bytes.AsMemory(), token));
                Assert.Equal(42, bytes[0]);
                firstAudio.SetResult();
                Assert.Equal(0, await stream.ReadAsync(bytes.AsMemory(), token));
                return true;
            });
        var playback = player.StreamReplyAndPlayAsync("Test PCM");
        await firstAudio.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.False(playback.IsCompleted);
        pcm.Finish.SetResult();
        Assert.False((await playback.WaitAsync(TimeSpan.FromSeconds(5))).Interrupted);
    }

    [Theory]
    [InlineData("Hello, I am Mana!", "")]
    [InlineData("Hello, I am Mana! Ready to go?", "Ready to go?")]
    [InlineData("Hello, I am Mana! I'm ready to help.", "I'm ready to help.")]
    [InlineData("Good evening. I am Mana.", "")]
    public async Task ChangedReplyDoesNotReplaySpokenContent(string finalReply, string expectedSpeech)
    {
        var stream = "{\"type\":\"sentence\",\"text\":\"Give me a second, I'm waking up.\"}\n" +
            "{\"type\":\"sentence\",\"text\":\"Hello, I am Mana.\"}\n" +
            JsonSerializer.Serialize(new { type = "final", reply = finalReply, changed = true }) + "\n";
        var player = new StreamingReplyPlayer(BuildFakeClient(stream, []), _ => Task.FromResult(true), _ => { });

        var (reply, changed, _, _, _) = await player.StreamReplyAndPlayAsync("hi");

        Assert.True(changed);
        Assert.Equal(finalReply, reply);
        Assert.Equal(expectedSpeech, player.UnspokenFinalReply);
    }

    [Fact]
    public async Task ShortOpeningClipGivesQueuedSpeechTimeToSynthesize()
    {
        using var audio = new System.IO.MemoryStream();
        using (var writer = new NAudio.Wave.WaveFileWriter(audio, new NAudio.Wave.WaveFormat(8000, 16, 1)))
        {
            writer.Write(new byte[8000], 0, 8000);
        }
        var wav = audio.ToArray();
        var secondSynthesis = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releaseSynthesis = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var played = 0;
        var requests = 0;
        var handler = new DelayedSpeechHandler(async () =>
        {
            if (Interlocked.Increment(ref requests) == 2)
            {
                secondSynthesis.SetResult();
                await releaseSynthesis.Task;
            }
            return wav;
        });
        var player = new StreamingReplyPlayer(new ManaBackendClient(handler), _ =>
        {
            Interlocked.Increment(ref played);
            return Task.FromResult(true);
        }, _ => { });

        var playback = player.ReplaySentencesAsync(["One.", "Two."]);
        await secondSynthesis.Task.WaitAsync(TimeSpan.FromSeconds(2));
        Assert.Equal(0, Volatile.Read(ref played));
        releaseSynthesis.SetResult();
        await playback.WaitAsync(TimeSpan.FromSeconds(2));
        Assert.Equal(2, played);
    }

    private sealed class DelayedSpeechHandler(Func<Task<byte[]>> synthesize) : HttpMessageHandler
    {
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            new(HttpStatusCode.OK) { Content = new ByteArrayContent(await synthesize()) };
    }

    // #914: a relationship note she made mid-reply reaches onNoted.
    [Fact]
    public async Task StreamReplyAndPlayAsync_PassesNotedEvents()
    {
        const string ndjson =
            "{\"type\":\"noted\",\"kind\":\"milestone\",\"id\":\"m1\",\"text\":\"Our first duet.\",\"date\":\"2026-09-20\",\"character\":\"mana\",\"characterName\":\"Mana\"}\n" +
            "{\"type\":\"sentence\",\"text\":\"Hehe.\"}\n" +
            "{\"type\":\"final\",\"reply\":\"Hehe.\",\"changed\":false}\n";
        var noted = new List<ReplyStreamEvent>();
        var player = new StreamingReplyPlayer(BuildFakeClient(ndjson, new List<string>()), _ => Task.FromResult(true), _ => { });

        var (reply, _, _, _, _) = await player.StreamReplyAndPlayAsync("sing with me", onNoted: noted.Add);

        Assert.Equal("Hehe.", reply);
        var milestone = Assert.Single(noted);
        Assert.Equal(("milestone", "m1", "Our first duet.", "2026-09-20", "mana"), (milestone.Kind, milestone.Id, milestone.Text, milestone.Date, milestone.Character));
    }

    // #914: group mode -- each sentence in its character's voice and chat
    // label; the sister's reaction plays too, and the first final is the reply.
    [Fact]
    public async Task StreamReplyAndPlayAsync_GroupReactionPlaysInHerVoiceAndTheFirstFinalIsTheReply()
    {
        const string ndjson =
            "{\"type\":\"sentence\",\"text\":\"Me.\",\"character\":\"mana\",\"characterName\":\"Mana\"}\n" +
            "{\"type\":\"final\",\"reply\":\"Me.\",\"changed\":false,\"character\":\"mana\",\"characterName\":\"Mana\"}\n" +
            "{\"type\":\"sentence\",\"text\":\"She wishes.\",\"character\":\"evil-mana\",\"characterName\":\"Evil Mana\"}\n" +
            "{\"type\":\"final\",\"reply\":\"She wishes.\",\"changed\":false,\"character\":\"evil-mana\",\"characterName\":\"Evil Mana\"}\n";
        var synthLog = new List<string>();
        var chat = new List<string>();
        var speaking = new List<string?>();
        StreamingReplyPlayer? player = null;
        player = new StreamingReplyPlayer(BuildFakeClient(ndjson, synthLog), _ =>
        {
            speaking.Add(player!.PlayingCharacter); // whose avatar lip-syncs
            return Task.FromResult(true);
        }, _ => { });

        var (reply, changed, _, interrupted, _) = await player.StreamReplyAndPlayAsync("who's smarter?", onSentence: (text, speaker) => chat.Add($"{speaker}: {text}"));

        Assert.Equal("Me.", reply);
        Assert.False(changed);
        Assert.False(interrupted);
        Assert.Equal(new[] { "synth:Me.@mana", "synth:She wishes.@evil-mana" }, synthLog);
        Assert.Equal(new[] { "Mana: Me.", "Evil Mana: She wishes." }, chat);
        Assert.Equal(new[] { "mana", "evil-mana" }, speaking);
        Assert.Null(player.PlayingCharacter);
    }

    [Fact]
    public async Task StreamReplyAndPlayAsync_SynthesizesNextSentenceWhileCurrentOneIsStillPlaying()
    {
        const string ndjson =
            "{\"type\":\"sentence\",\"text\":\"One.\"}\n" +
            "{\"type\":\"sentence\",\"text\":\"Two.\"}\n" +
            "{\"type\":\"final\",\"reply\":\"One. Two.\",\"changed\":false}\n";
        var synthLog = new List<string>();
        var client = BuildFakeClient(ndjson, synthLog);

        var firstPlayback = new TaskCompletionSource<bool>();
        var playCallCount = 0;

        var player = new StreamingReplyPlayer(
            client,
            _ =>
            {
                playCallCount++;
                // Only the first Play() call blocks (until the test
                // releases it below) -- everything after that is where we
                // check that synthesis of the second sentence was already
                // dispatched while the first sentence is still "playing".
                return playCallCount == 1 ? firstPlayback.Task : Task.FromResult(true);
            },
            _ => { });

        var runTask = player.StreamReplyAndPlayAsync("hi");

        // Let the reader/synth pipeline (all in-memory, no real I/O) reach
        // its quiescent point: blocked on the first playAsync call, with
        // the second sentence's synthesis already dispatched.
        await Task.Delay(100);

        Assert.False(runTask.IsCompleted);
        Assert.Contains("synth:Two.", synthLog);

        firstPlayback.SetResult(true);
        var (reply, changed, _, interrupted, _) = await runTask;

        Assert.Equal("One. Two.", reply);
        Assert.False(changed);
        Assert.False(interrupted);
    }

    [Fact]
    public async Task StreamReplyAndPlayAsync_ChangedTrueWithNoSentencesDoesNotSetTalking()
    {
        const string ndjson = "{\"type\":\"final\",\"reply\":\"Tool result.\",\"changed\":true}\n";
        var synthLog = new List<string>();
        var talkingStates = new List<bool>();
        var client = BuildFakeClient(ndjson, synthLog);

        var player = new StreamingReplyPlayer(client, _ => Task.FromResult(true), talking => talkingStates.Add(talking));

        var (reply, changed, _, interrupted, _) = await player.StreamReplyAndPlayAsync("hi");

        Assert.Equal("Tool result.", reply);
        Assert.True(changed);
        Assert.False(interrupted);
        Assert.Empty(synthLog);
        Assert.Empty(talkingStates);
    }

    // #661: "tool" start/end events drive the avatar's Working state.
    [Fact]
    public async Task StreamReplyAndPlayAsync_ReportsToolStartAndEnd()
    {
        const string ndjson =
            "{\"type\":\"tool\",\"name\":\"web_search\",\"phase\":\"start\"}\n" +
            "{\"type\":\"tool\",\"name\":\"web_search\",\"phase\":\"end\"}\n" +
            "{\"type\":\"final\",\"reply\":\"Found it.\",\"changed\":true}\n";
        var toolStates = new List<bool>();
        var player = new StreamingReplyPlayer(BuildFakeClient(ndjson, []), _ => Task.FromResult(true), _ => { }, running => toolStates.Add(running));

        var (reply, _, _, _, _) = await player.StreamReplyAndPlayAsync("look it up");

        Assert.Equal("Found it.", reply);
        Assert.Equal([true, false], toolStates);
    }

    // #681: VoiceLoop's active preset reaches /reply/stream through here.
    [Fact]
    public async Task StreamReplyAndPlayAsync_ForwardsPresetIdToTheRequest()
    {
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(System.Net.HttpStatusCode.OK)
            {
                Content = new StringContent("{\"type\":\"final\",\"reply\":\"ok\",\"changed\":false}\n"),
            };
        });
        var player = new StreamingReplyPlayer(new ManaBackendClient(handler), _ => Task.FromResult(true), _ => { });

        await player.StreamReplyAndPlayAsync("hi", presetId: "preset-1");

        Assert.Contains("\"presetId\":\"preset-1\"", body);
    }

    // #963: the turn's source reaches /reply/stream, so a typed turn gets the
    // longer mid-game wiki wait; without one nothing is sent.
    [Theory]
    [InlineData("typed", "\"source\":\"typed\"")]
    [InlineData("voice", "\"source\":\"voice\"")]
    [InlineData(null, null)]
    public async Task StreamReplyAndPlayAsync_ForwardsTheTurnSource(string? source, string? expected)
    {
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(System.Net.HttpStatusCode.OK)
            {
                Content = new StringContent("{\"type\":\"final\",\"reply\":\"ok\",\"changed\":false}\n"),
            };
        });
        var player = new StreamingReplyPlayer(new ManaBackendClient(handler), _ => Task.FromResult(true), _ => { });

        await player.StreamReplyAndPlayAsync("hi", source: source);

        if (expected is null)
        {
            Assert.DoesNotContain("source", body!);
        }
        else
        {
            Assert.Contains(expected, body);
        }
    }

    // #675: VoiceLoop's deep-thinking toggle reaches /reply/stream through here,
    // as a request field (never by rewriting the user's text): true thinks,
    // false ends Mana's own deep thinking (Q12b), null sends nothing. The
    // final event's deepThinking (Mana's own is on) comes back for the button.
    [Theory]
    [InlineData(true, "\"thinkHarder\":true")]
    [InlineData(false, "\"thinkHarder\":false")]
    [InlineData(null, null)]
    public async Task StreamReplyAndPlayAsync_SendsThinkHarderAndReadsDeepThinking(bool? thinkHarder, string? expected)
    {
        string? body = null;
        var handler = new FakeHttpMessageHandler(request =>
        {
            body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
            return new HttpResponseMessage(System.Net.HttpStatusCode.OK)
            {
                Content = new StringContent("{\"type\":\"final\",\"reply\":\"ok\",\"changed\":false,\"deepThinking\":" + (thinkHarder is null ? "true" : "false") + "}\n"),
            };
        });
        var player = new StreamingReplyPlayer(new ManaBackendClient(handler), _ => Task.FromResult(true), _ => { });

        await player.StreamReplyAndPlayAsync("hi", thinkHarder: thinkHarder);

        if (expected is null)
        {
            Assert.DoesNotContain("thinkHarder", body!);
        }
        else
        {
            Assert.Contains(expected, body!);
        }
        Assert.Contains("\"text\":\"hi\"", body);
        Assert.Equal(thinkHarder is null, player.FinalDeepThinking);
    }

    [Fact]
    public async Task StreamReplyAndPlayAsync_ThrowsOnErrorFinalEvent()
    {
        const string ndjson = "{\"type\":\"final\",\"error\":\"no local vision model available\"}\n";
        var client = BuildFakeClient(ndjson, new List<string>());
        var player = new StreamingReplyPlayer(client, _ => Task.FromResult(true), _ => { });

        var ex = await Assert.ThrowsAsync<InvalidOperationException>(() => player.StreamReplyAndPlayAsync("hi"));
        Assert.Equal("no local vision model available", ex.Message);
    }

    [Fact]
    public async Task StreamReplyAndPlayAsync_ThrowsWhenStreamEndsWithoutAFinalEvent()
    {
        const string ndjson = "{\"type\":\"sentence\",\"text\":\"Hello.\"}\n";
        var synthLog = new List<string>();
        var client = BuildFakeClient(ndjson, synthLog);
        var player = new StreamingReplyPlayer(client, _ => Task.FromResult(true), _ => { });

        await Assert.ThrowsAsync<InvalidOperationException>(() => player.StreamReplyAndPlayAsync("hi"));
    }

    [Fact]
    public async Task StreamReplyAndPlayAsync_SkipsWhitespaceOnlySentenceEvents()
    {
        const string ndjson =
            "{\"type\":\"sentence\",\"text\":\"   \"}\n" +
            "{\"type\":\"sentence\",\"text\":\"Real sentence.\"}\n" +
            "{\"type\":\"final\",\"reply\":\"Real sentence.\",\"changed\":false}\n";
        var synthLog = new List<string>();
        var client = BuildFakeClient(ndjson, synthLog);
        var player = new StreamingReplyPlayer(client, _ => Task.FromResult(true), _ => { });

        var (reply, changed, _, interrupted, _) = await player.StreamReplyAndPlayAsync("hi");

        Assert.Equal("Real sentence.", reply);
        Assert.False(changed);
        Assert.False(interrupted);
        Assert.Equal(new[] { "synth:Real sentence." }, synthLog);
    }

    // #479 sub-project 3: playAsync reporting completedNaturally: false
    // (a barge-in interruption) must stop the pipeline immediately --
    // no further sentences synthesized/played, Reply is null (nothing
    // meaningful to report), and Interrupted is true.
    [Fact]
    public async Task StreamReplyAndPlayAsync_StopsImmediatelyWhenPlaybackReportsInterrupted()
    {
        const string ndjson =
            "{\"type\":\"sentence\",\"text\":\"One.\"}\n" +
            "{\"type\":\"sentence\",\"text\":\"Two.\"}\n" +
            "{\"type\":\"final\",\"reply\":\"One. Two.\",\"changed\":false}\n";
        var synthLog = new List<string>();
        var playLog = new List<string>();
        var talkingStates = new List<bool>();
        var client = BuildFakeClient(ndjson, synthLog);

        var player = new StreamingReplyPlayer(
            client,
            audio =>
            {
                playLog.Add($"play:{audio.Length}bytes");
                return Task.FromResult(false); // interrupted on the very first chunk
            },
            talking => talkingStates.Add(talking));

        var (reply, changed, expression, interrupted, _) = await player.StreamReplyAndPlayAsync("hi");

        Assert.Null(reply);
        Assert.False(changed);
        Assert.Null(expression);
        Assert.True(interrupted);
        Assert.Single(playLog); // never attempted to play a second chunk
        Assert.Equal(new[] { true, false }, talkingStates); // still reports talking stopped
    }

    [Fact]
    public async Task StreamReplyAndPlayAsync_DoesNotThrowWhenInterruptedEvenIfTheServerReplyIsMalformed()
    {
        // No final event at all in this NDJSON (would normally throw "ended
        // without a final event") -- but since playback was interrupted
        // before the read side was ever awaited, that malformed-stream
        // detail must never surface to the caller.
        const string ndjson = "{\"type\":\"sentence\",\"text\":\"One.\"}\n";
        var synthLog = new List<string>();
        var client = BuildFakeClient(ndjson, synthLog);

        var player = new StreamingReplyPlayer(client, _ => Task.FromResult(false), _ => { });

        var (reply, _, _, interrupted, _) = await player.StreamReplyAndPlayAsync("hi");

        Assert.True(interrupted);
        Assert.Null(reply);
    }

    // #513: on interruption, Pending must be exactly the sentences that had
    // streamed but hadn't started playing -- the one-ahead lookahead's
    // sentence (already pulled out of the channel for synthesis) plus
    // everything still queued behind it -- and must NOT include the
    // sentence that was actually playing when the cut happened.
    [Fact]
    public async Task StreamReplyAndPlayAsync_ReportsUnplayedSentencesAsPendingWhenInterrupted()
    {
        const string ndjson =
            "{\"type\":\"sentence\",\"text\":\"One.\"}\n" +
            "{\"type\":\"sentence\",\"text\":\"Two.\"}\n" +
            "{\"type\":\"sentence\",\"text\":\"Three.\"}\n" +
            "{\"type\":\"sentence\",\"text\":\"Four.\"}\n" +
            "{\"type\":\"final\",\"reply\":\"One. Two. Three. Four.\",\"changed\":false}\n";
        var synthLog = new List<string>();
        var client = BuildFakeClient(ndjson, synthLog);

        var firstPlayback = new TaskCompletionSource<bool>();
        var player = new StreamingReplyPlayer(client, _ => firstPlayback.Task, _ => { });

        var runTask = player.StreamReplyAndPlayAsync("hi");

        // Let the reader stream every sentence into the queue and the
        // lookahead pull "Two." out for synthesis, while "One." is still
        // "playing" -- then cut it off.
        await Task.Delay(100);
        Assert.Contains("synth:Two.", synthLog);
        firstPlayback.SetResult(false);

        var (_, _, _, interrupted, pending) = await runTask;

        Assert.True(interrupted);
        Assert.Equal(new[] { "Two.", "Three.", "Four." }, pending);
    }

    [Fact]
    public async Task ReplaySentencesAsync_PlaysTheGivenSentencesInOrderThroughTheSamePipeline()
    {
        var synthLog = new List<string>();
        var playLog = new List<string>();
        var talkingStates = new List<bool>();
        var client = BuildFakeClient("", synthLog);

        var player = new StreamingReplyPlayer(
            client,
            audio =>
            {
                playLog.Add($"play:{audio.Length}bytes");
                return Task.FromResult(true);
            },
            talking => talkingStates.Add(talking));

        var (interrupted, pending) = await player.ReplaySentencesAsync(new[] { "Two.", "Three." });

        Assert.False(interrupted);
        Assert.Empty(pending);
        Assert.Equal(new[] { "synth:Two.", "synth:Three." }, synthLog);
        Assert.Equal(2, playLog.Count);
        Assert.Equal(new[] { true, false }, talkingStates);
    }

    // A resume can itself be interrupted -- the leftovers come back as
    // Pending again so the caller can hold them a second time.
    [Fact]
    public async Task ReplaySentencesAsync_ReportsRemainingSentencesAsPendingWhenInterrupted()
    {
        var synthLog = new List<string>();
        var client = BuildFakeClient("", synthLog);
        var player = new StreamingReplyPlayer(client, _ => Task.FromResult(false), _ => { });

        var (interrupted, pending) = await player.ReplaySentencesAsync(new[] { "One.", "Two.", "Three." });

        Assert.True(interrupted);
        Assert.Equal(new[] { "Two.", "Three." }, pending);
    }

    [Fact]
    public async Task ReplaySentencesAsync_WithNoSentencesDoesNothing()
    {
        var talkingStates = new List<bool>();
        var client = BuildFakeClient("", new List<string>());
        var player = new StreamingReplyPlayer(client, _ => Task.FromResult(true), talking => talkingStates.Add(talking));

        var (interrupted, pending) = await player.ReplaySentencesAsync(Array.Empty<string>());

        Assert.False(interrupted);
        Assert.Empty(pending);
        Assert.Empty(talkingStates);
    }

    // The sentence that was actually playing when the cut happened must
    // never come back as Pending -- with nothing queued behind it, Pending
    // is empty, which is what tells the caller there's nothing to hold.
    // This is the one case where the "lookahead is no longer pending once
    // it becomes the current sentence" reset is load-bearing.
    [Fact]
    public async Task ReplaySentencesAsync_InterruptedOnTheLastSentenceReportsNothingPending()
    {
        var client = BuildFakeClient("", new List<string>());
        var player = new StreamingReplyPlayer(client, _ => Task.FromResult(false), _ => { });

        var (interrupted, pending) = await player.ReplaySentencesAsync(new[] { "One." });

        Assert.True(interrupted);
        Assert.Empty(pending);
    }

    [Fact]
    public async Task ReplaySentencesAsync_InterruptedOnALaterSentenceReportsOnlyWhatFollowsIt()
    {
        var client = BuildFakeClient("", new List<string>());
        var playCallCount = 0;
        var player = new StreamingReplyPlayer(
            client,
            _ => Task.FromResult(++playCallCount < 2), // "One." plays through, "Two." gets cut off
            _ => { });

        var (interrupted, pending) = await player.ReplaySentencesAsync(new[] { "One.", "Two.", "Three." });

        Assert.True(interrupted);
        Assert.Equal(new[] { "Three." }, pending);
    }

    // #623: each sentence's emotion tag reaches onSentencePlaying with its
    // text, and the final event's is kept for a one-clip replay. #909: and
    // /synthesize, so it styles her voice too.
    [Fact]
    public async Task StreamReplyAndPlayAsync_PassesEachSentencesEmotionAndKeepsTheFinalOne()
    {
        const string ndjson =
            "{\"type\":\"sentence\",\"text\":\"Hi.\"}\n" +
            "{\"type\":\"sentence\",\"text\":\"You're back!\",\"emotion\":\"happy\"}\n" +
            "{\"type\":\"final\",\"reply\":\"Hi. You're back!\",\"changed\":false,\"emotion\":\"happy\"}\n";
        var playing = new List<string>();
        var synthLog = new List<string>();
        var player = new StreamingReplyPlayer(
            BuildFakeClient(ndjson, synthLog), _ => Task.FromResult(true), _ => { }, null,
            (text, emotion, _) => playing.Add($"{text}|{emotion}"));

        await player.StreamReplyAndPlayAsync("hi");

        Assert.Equal(new[] { "Hi.|", "You're back!|happy" }, playing);
        Assert.Equal(new[] { "synth:Hi.", "synth:You're back!|happy" }, synthLog);
        Assert.Equal("happy", player.FinalEmotion);
    }

    // #687: the status line's "synthesizing sentence n".
    [Fact]
    public async Task SynthesizingSentence_CountsEachSentenceWhileItsVoiceIsMade()
    {
        var seen = new List<int?>();
        StreamingReplyPlayer? player = null;
        var handler = new FakeHttpMessageHandler(_ =>
        {
            seen.Add(player!.SynthesizingSentence);
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent(new byte[] { 1, 2, 3 }) };
        });
        player = new StreamingReplyPlayer(new ManaBackendClient(handler), _ => Task.FromResult(true), _ => { });

        await player.ReplaySentencesAsync(new[] { "One.", "Two." });

        Assert.Equal(new int?[] { 1, 2 }, seen);
        Assert.Null(player.SynthesizingSentence);
    }

    // #1337: "tool" events with the whole step reach the chat in order; a
    // step without a textOffset (older backend) is left to the poll.
    [Fact]
    public async Task StreamReplyAndPlayAsync_ReportsStepsFromToolEvents()
    {
        const string ndjson = """
            {"type":"tool","name":"coding__run_command","phase":"start","id":"s1","kind":"command","status":"running","segment":0,"textOffset":6}
            {"type":"tool","name":"x","phase":"start","id":"old","kind":"tool","status":"running","segment":0}
            {"type":"tool","name":"coding__run_command","phase":"end","id":"s1","kind":"command","status":"done","segment":0,"textOffset":6}
            {"type":"final","reply":"Done.","changed":true}

            """;
        var reports = new List<AgentSteps>();
        var player = new StreamingReplyPlayer(BuildFakeClient(ndjson, []), _ => Task.FromResult(true), _ => { }, onSteps: reports.Add);

        await player.StreamReplyAndPlayAsync("run it");

        Assert.Equal(new[] { "running", "done", "done" }, reports.Select(r => r.Steps.Single().Status));
        Assert.Equal(new[] { true, true, false }, reports.Select(r => r.Running));
        Assert.Equal(6, reports[0].Steps[0].TextOffset);
        Assert.Single(reports.Select(r => r.RunId).Distinct());
    }

    // #1354: reasoning tokens stream via onThought and attach to FinalThought without triggering TTS
    [Fact]
    public async Task StreamReplyAndPlayAsync_PassesThroughThoughtAndRecordsFinalThought()
    {
        const string ndjson = """
            {"type":"thought","text":"Thinking step 1."}
            {"type":"thought","text":" Thinking step 2."}
            {"type":"sentence","text":"Here is the result."}
            {"type":"final","reply":"Here is the result.","thought":"Thinking step 1. Thinking step 2.","changed":false}

            """;
        var thoughts = new List<string>();
        var sentences = new List<string>();
        var synthLog = new List<string>();
        var player = new StreamingReplyPlayer(BuildFakeClient(ndjson, synthLog), _ => Task.FromResult(true), _ => { });

        var (reply, changed, _, interrupted, _) = await player.StreamReplyAndPlayAsync(
            "test command",
            onSentence: (text, _) => sentences.Add(text),
            onThought: text => thoughts.Add(text));

        Assert.Equal("Here is the result.", reply);
        Assert.False(changed);
        Assert.False(interrupted);
        Assert.Equal(new[] { "Thinking step 1.", " Thinking step 2." }, thoughts);
        Assert.Equal("Thinking step 1. Thinking step 2.", player.FinalThought);
        Assert.Equal(new[] { "Here is the result." }, sentences);
        // Ensure reasoning tokens were never synthesized into speech
        Assert.Equal(new[] { "synth:Here is the result." }, synthLog);
    }

    // #1329: Spoken replies don't read citation markers aloud, and FinalSources captures verified web sources
    [Fact]
    public async Task StreamReplyAndPlayAsync_StripsCitationsFromSynthesisAndRecordsFinalSources()
    {
        const string ndjson = """
            {"type":"sentence","text":"Paris is the capital of France [1]."}
            {"type":"sentence","text":"It has many famous museums [2](https://example.com/museums)."}
            {"type":"final","reply":"Paris is the capital of France [1](https://example.com/paris). It has many famous museums [2](https://example.com/museums).","sources":[{"index":1,"title":"Paris Guide","url":"https://example.com/paris"},{"index":2,"title":"Museums","url":"https://example.com/museums"}],"changed":false}

            """;
        var sentences = new List<string>();
        var synthLog = new List<string>();
        var player = new StreamingReplyPlayer(BuildFakeClient(ndjson, synthLog), _ => Task.FromResult(true), _ => { });

        var (reply, changed, _, interrupted, _) = await player.StreamReplyAndPlayAsync(
            "where is Paris?",
            onSentence: (text, _) => sentences.Add(text));

        Assert.NotNull(reply);
        Assert.Contains("[1](https://example.com/paris)", reply);
        Assert.False(changed);
        Assert.False(interrupted);

        // FinalSources parsed from final event
        Assert.NotNull(player.FinalSources);
        Assert.Equal(2, player.FinalSources.Count);
        Assert.Equal(1, player.FinalSources[0].Index);
        Assert.Equal("Paris Guide", player.FinalSources[0].Title);
        Assert.Equal("https://example.com/paris", player.FinalSources[0].Url);

        // TTS synthesis received cleaned text with markers stripped
        Assert.Equal(2, synthLog.Count);
        Assert.Equal("synth:Paris is the capital of France.", synthLog[0]);
        Assert.Equal("synth:It has many famous museums.", synthLog[1]);
    }
}
