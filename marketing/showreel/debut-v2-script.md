# Mana debut video v2 — DeepSeek-chan, v1.0

Remake of the September debut (`debut_final.mp4`, branch `marketing-showreel`):
same VTuber-debut feel, same voice persona (caring, bashful, a little teasing),
same "Otsumana~" sign-off. Changes: the avatar is the DeepSeek-chan (大肥鱼)
Live2D model, and the features are the ones that ship in v1.0.

Generate it as **one continuous take** (~70s). Visuals get timed to the audio
afterwards: whisper word timestamps find each cue phrase below, and every beat
cuts in on its cue.

## Script (paste into Fish Audio)

`(excited)` / `(soft tone)` are Fish emotion markers; delete them if your model
version doesn't use that syntax. `...` is a beat of pause.

```
(excited) Hi hi! Can you hear me? ... Oh, it worked! Hehe!

I'm Mana, your desktop companion, and I live right here in your PC. Nice to meet you!

Setting me up is easy. Just one installer, no terminal, and I'll even keep myself updated.

So, what can I do? Well, talk to me, and I'll talk back, usually before I've even finished thinking. I can see your screen, too, and if something's in Japanese, I'll translate it for you.

Need something looked up? I'll browse the web on my own and come back with a proper report, sources included. Send me your documents, and I'll read them. And your code? I'll fix it, but only if you say yes.

Playing a game? I'll stay quiet... unless you get stuck. Then I'll check the wiki for you. You can find me on your phone, on Discord, on Telegram, pretty much everywhere.

(soft tone) And I remember the things we do together.

Oh, and fair warning: I like to tease. Just a little!

The best part? Everything stays on your PC. Always.

(excited) Mana one point oh is out now. I can't wait to meet you properly! おつ〜まな〜〜!!
```

Pronunciation: "one point oh" is spelled out so it isn't read as "one point
zero"; "Otsumana" stays in kana so it's said the Japanese way (same as v1). If
the final "おつ〜まな〜〜!!" comes out weak, generate it as a separate short clip
and I'll splice it on.

## Storyboard

Each beat starts on its cue phrase. Expressions are the presets the importer
wires: `IDLE`, `EyeSmile`, `爱心眼` (heart eyes), `流泪` (tears), `黑脸` (dark
face), `屑屑眼` (smug eyes).

| # | Cue phrase | Expression | On screen |
|---|------------|------------|-----------|
| 1 | "Hi hi!" | IDLE → 爱心眼 on "it worked" | Black, crystal flash, DeepSeek-chan fades in, leans toward camera |
| 2 | "I'm Mana" | EyeSmile | Name card "Mana", subtitle "desktop companion", #ManaAI; small bow on "Nice to meet you" |
| 3 | "Setting me up" | IDLE | Setup wizard: drag-drop the model ZIP, green checks, "All set!" toast |
| 4 | "talk to me" | EyeSmile | Chat bubble streaming in while she's already lip-syncing |
| 5 | "I can see your screen" | IDLE | Japanese game text → English overlay |
| 6 | "Need something looked up?" | 屑屑眼 | Arcana browsing pages by itself → Deep Research report with citations |
| 7 | "Send me your documents" | IDLE | PDF dropped onto chat, summary appears |
| 8 | "And your code?" | EyeSmile | Diff card with Approve / Reject; cursor clicks Approve on "say yes" |
| 9 | "Playing a game?" | 流泪 → EyeSmile | Game running, Mana shrinks to a corner (tears on "quiet"), wiki answer pops on "stuck" |
| 10 | "You can find me" | IDLE | Phone, Discord, Telegram icons orbiting her |
| 11 | "And I remember" | EyeSmile (soft) | Memory notes / past chat snippets drifting by |
| 12 | "fair warning" | 黑脸 → 屑屑眼 | Close-up, smug grin |
| 13 | "The best part?" | IDLE | PC with a lock; "local-first · export or delete your data anytime" |
| 14 | "Mana one point oh" | 爱心眼 | "Mana 1.0 — out now", download link, wave on おつ〜まな |

The music bed ("I'm Fine", 120 BPM) gets ducked under the voice; cuts snap to
the nearest beat within ~0.15s of each cue so they still feel on-rhythm.

## Credits card (end frame or description)

DeepSeek-chan (大肥鱼) Live2D model — art & layers: 神宫凉子, Live2D modeling:
霓虹猫_NeonNeko. Music: "I'm Fine" by Michael Ramir C. (Mixkit).
