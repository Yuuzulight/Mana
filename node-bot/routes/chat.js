const { ValidationError, optionalString, requireFile, requireString, sendValidationError } = require('../request-validation');
const { isRestartCommand } = require('../admin-restart');
const { ADMIN_KEY_REQUIRED_ERROR, isLocalRestartRequest, presentsAdminKey } = require('../admin-key');
const { DocumentApprovalError } = require('../document-access');
const { AudioAttachmentError, detectAudioContainer, transcribeAudioAttachment } = require('../chat-audio-attachment');
const path = require('node:path');
const attachmentFormats = require('../../plugins/document-reader/attachment-formats.json');
const { runPluginInputHooks } = require('../capabilities/registry');
const { verifyAndFilterCitations } = require('../utils/citation-check');
const { createAttachmentSources, stripAttachmentMarkers } = require('../utils/attachment-citations');
const joinPromptParts = (...parts) => parts.filter(Boolean).join("\n\n");
const IMAGE_DESCRIBE_SYSTEM_PROMPT =
  "You describe images for another assistant that cannot see them. Be factual and specific.";
const IMAGE_DESCRIBE_PROMPT =
  "Describe this image so someone who can't see it could answer questions about it. " +
  "Copy any visible text word for word (error messages, code, UI labels), then say what it shows " +
  "and anything that looks wrong or notable. If a message from the person who sent it follows, " +
  "focus on what it needs, but don't answer it.";
const DESKTOP_DOCUMENT_PURPOSE = 'desktop chat';
const LOCAL_DOCUMENT_ERROR = 'Document attachment is only available from this PC.';
const MAX_DESKTOP_DOCUMENTS = 8;
const desktopAudioExtensions = new Set(attachmentFormats.audioExtensions);
const desktopDocumentExtensions = new Set([
  ...attachmentFormats.documentExtensions,
  ...attachmentFormats.utf8TextExtensions,
]);

const extensionOf = filePath => path.extname(filePath).slice(1).toLowerCase();

function parseDesktopDocuments(body) {
  const sessionId = requireString(body?.sessionId, 'sessionId');
  if (sessionId.length > 256) throw new ValidationError('Invalid document approval scope');
  if (!Array.isArray(body?.documents) || !body.documents.length || body.documents.length > MAX_DESKTOP_DOCUMENTS) {
    throw new ValidationError(`Attach between 1 and ${MAX_DESKTOP_DOCUMENTS} documents.`);
  }
  const documents = body.documents.map((value) => {
    const filePath = requireString(value, 'Document path');
    if (filePath.length > 32768 || filePath.includes('\0') || !path.isAbsolute(filePath)) {
      throw new ValidationError('An absolute document path is required.');
    }
    const extension = extensionOf(filePath);
    if (!desktopDocumentExtensions.has(extension) && !desktopAudioExtensions.has(extension)) {
      throw new ValidationError('This attachment type is not supported.');
    }
    return path.resolve(filePath);
  });
  const unique = [...new Set(documents)];
  if (unique.filter(filePath => desktopAudioExtensions.has(extensionOf(filePath))).length > 2) {
    throw new ValidationError('Attach at most two audio files per message.');
  }
  return { documents: unique, sessionId };
}

function registerChatRoutes(context) {
let messageNumber = 0;

let lastSpeakerId = null;

function pickGroupSpeakers(text) {
    const partner = context.characters?.groupPartner?.();
    if (!partner) return null;
    const active = context.characters.active();
    const named = context.characters.mentioned(text).filter((c) => c.id === active.id || c.id === partner.id);
    const first = named.length === 1 ? named[0] : lastSpeakerId === active.id ? partner : active;
    return { first, second: first.id === active.id ? partner : active };
  }

const GROUP_REACTION_MAX_FIRST_CHARS = 300;

const wantsGroupReaction = (replyMeta, usedTools, reply) =>
    (replyMeta.mode === "casual" || replyMeta.mode === "chat") &&
    replyMeta.streamedMatchesFinal === true &&
    !usedTools &&
    typeof reply === "string" &&
    reply.trim().length > 0 &&
    reply.length <= GROUP_REACTION_MAX_FIRST_CHARS;

let warnedSessionless = false;

function warnIfSessionless(sessionId) {
    if (sessionId || warnedSessionless) return;
    warnedSessionless = true;
    console.warn(
      "Chat turn received without a sessionId: it is not saved to memory (warning shown once).",
    );
  }

async function runInputHooks(text, source, sessionId, hasImages, onSaved) {
    warnIfSessionless(sessionId);
    const input = await runPluginInputHooks(
      context.capabilities,
      { text, source, sessionId, hasImages },
      { pluginSettingsStore: context.pluginSettingsStore },
    );
    if (input.reply && sessionId && typeof context.recordChatTurn === "function") {
      context.recordChatTurn(sessionId, input.text || "(shared an image)", input.reply, onSaved);
    }
    return input;
  }

async function prepareImageTurn(text, images, modelProfile) {
    if (typeof context.chatAcceptsImages === "function" && context.chatAcceptsImages(modelProfile)) {
      return { text: text || "(shared an image)", images };
    }
    let description;
    try {
      description = await context.runVisionReply(
        joinPromptParts(IMAGE_DESCRIBE_PROMPT, text && `Their message: ${text}`),
        images,
        512,
        IMAGE_DESCRIBE_SYSTEM_PROMPT,
      );
    } catch (e) {
      if (e.code !== "VISION_PAUSED_GAMING") throw e;
      // #889: the chat model still answers, and says why it can't see it.
      console.log("Image turn: vision is paused while gaming");
      const note = "[An image was attached, but vision is paused while a game is running, so you can't see it. Say so.]";
      return { text: joinPromptParts(note, text), images: [] };
    }
    console.log(`Image turn: text-only chat model, vision model described ${images.length} image(s)`);
    return { text: joinPromptParts(`[Image: ${description}]`, text), images: [] };
  }

async function prepareDocumentTurn(text, documents, sessionId, analysisFiles, approvedDocuments, attachmentSources) {
    if (!documents || documents.length === 0) {
      return text;
    }
    const documentReader = require("../../plugins/document-reader/document-reader");
    // Only scanned PDFs need OCR; text documents must not start a worker.
    const runOcr = typeof context.getScreenOcrWorker === "function" ? async (image) => {
      const worker = await context.getScreenOcrWorker();
      const result = await worker.recognize(image);
      return result?.data?.text || "";
    } : undefined;

    const notes = [];
    for (const [index, docPath] of documents.entries()) {
      if (!context.documentAccess) throw new Error('Document approval is unavailable');
      const access = approvedDocuments
        ? approvedDocuments[index]
        : await context.documentAccess.authorize(docPath, { sessionId: sessionId || '', purpose: 'chat' });
      if (access.status !== 'approved') {
        notes.push(`[Document access ${access.status}. No file content has been read. Approval request: ${access.requestId || 'none'}. Do not claim to have read this file.]`);
        continue;
      }
      analysisFiles?.push({ path: access.sourceLabel, name: access.filename, buffer: access.buffer });
      notes.push(`[Approved Python analysis input: ${access.sourceLabel}. This path is available to analysis__run_python for this turn.]`);
      const res = await documentReader.extractAndPrepareForChat(access.buffer, {
        runOcr,
        filename: access.filename,
        sourceLabel: access.sourceLabel,
        includePages: Boolean(attachmentSources),
      });
      if (res.ok && res.type === "pdf") attachmentSources?.addPdf(access.filename, res.pages);
      if (!res.ok) {
        notes.push(
          `[Attached document "${res.fileName}" could not be read: ${res.error}. Explain clearly to the user why you cannot read this file.]`,
        );
      } else if (res.chunked) {
        notes.push(
          `[Attached document "${res.fileName}" (${res.type.toUpperCase()}, ${res.chars} characters) is a large document. It has been chunked across ${res.chunksCount} parts and indexed into your local knowledge retriever so you can search and cite it.\n\nBeginning overview:\n${res.excerpt}\n...\nUse your retriever/memory search if you need more details from other sections.]`,
        );
      } else {
        notes.push(
          `[Attached document: ${res.fileName} (${res.type.toUpperCase()}, ${res.chars} characters)]\n\n${res.text}`,
        );
      }
    }

    const userPrompt = text ? text : "(shared attached document(s))";
    return joinPromptParts(...notes, userPrompt);
  }

async function prepareDesktopFiles(documents, files, runWhisper, signal, env) {
    const documentPaths = [];
    const approvedDocuments = [];
    const approvedAudio = [];
    for (const [index, file] of files.entries()) {
      const filePath = documents[index];
      const extension = extensionOf(filePath);
      if (desktopAudioExtensions.has(extension)) {
        const { filename, sourceLabel } = file;
        if (extensionOf(filename) !== extension) throw new AudioAttachmentError('The attached audio file does not match its format.');
        const result = await transcribeAudioAttachment(file, { runWhisper, signal, env });
        // Only the transcript and source metadata can reach chat or tools.
        approvedAudio.push({ filename, sourceLabel, ...result });
      } else {
        if (desktopAudioExtensions.has(extensionOf(file.filename)) || detectAudioContainer(file.buffer)) {
          throw new AudioAttachmentError('Use a WAV, MP3, or M4A extension for audio attachments.');
        }
        documentPaths.push(filePath);
        approvedDocuments.push(file);
      }
    }
    return { documentPaths, approvedDocuments, approvedAudio };
  }

context.app.post("/documents/preflight", async (req, res) => {
    if (!isLocalRestartRequest(req)) return res.status(403).json({ error: LOCAL_DOCUMENT_ERROR });
    if (!presentsAdminKey(req, context.env)) return res.status(403).json({ error: ADMIN_KEY_REQUIRED_ERROR });
    try {
      const { documents, sessionId } = parseDesktopDocuments(req.body);
      if (!context.documentAccess) throw new Error('Document approval is unavailable');
      return res.json(await context.documentAccess.preflight(documents, { sessionId, purpose: DESKTOP_DOCUMENT_PURPOSE }));
    } catch (e) {
      if (e instanceof ValidationError) return sendValidationError(res, e);
      if (e instanceof DocumentApprovalError) return res.status(409).json({ error: e.message });
      console.error(e);
      return res.status(500).json({ error: 'Could not prepare document approvals.' });
    }
  });

context.app.post("/reply", async (req, res) => {
    messageNumber += 1; // #914: a new message ends any pending group reaction
    try {
      // An attached image or document joins the chat turn (#679, #1325);
      // text becomes optional because the attachment can carry the question.
      const image =
        typeof req.body?.image === "string" && req.body.image.trim()
          ? req.body.image.trim()
          : null;
      const rawDocuments = Array.isArray(req.body?.documents)
        ? req.body.documents
        : typeof req.body?.document === "string"
          ? [req.body.document]
          : [];
      const documents = rawDocuments
        .filter((d) => (typeof d === "string" && d.trim()) || (d && typeof d === "object" && d.path))
        .map((d) => (typeof d === "string" ? d.trim() : d.path.trim()));

      const transcript = image || documents.length > 0
        ? optionalString(req.body?.text, "text", "")
        : requireString(req.body?.text, "text");

      if (isRestartCommand(transcript)) {
        if (!context.hasRestartController(context.restartController)) {
          return res.status(500).json({ error: "restart controller is not configured" });
        }

        const payload = context.restartController.buildAcceptedPayload();
        context.scheduleRestartAfterFinish(res, context.restartController);
        return res.json({
          reply: payload.message,
          restart: payload,
          ttsConfigured: false,
        });
      }

      const sessionId = optionalString(req.body?.sessionId, "sessionId", null);
      const input = await runInputHooks(
        transcript,
        optionalString(req.body?.source, "source", "typed"),
        sessionId,
        Boolean(image),
      );
      if (input.reply) {
        return res.json({ reply: input.reply, ttsConfigured: context.TTS_PROVIDER !== "none" });
      }

      const analysisFiles = [];
      if (documents.length > 0) {
        input.text = await prepareDocumentTurn(input.text, documents, sessionId, analysisFiles);
      }

      if (image) {
        if (typeof context.getVisionStatus === "function") {
          const vision = context.getVisionStatus();
          if (!vision || !vision.available) {
            return res.status(503).json({
              error: "no local vision model available",
              detail: vision ? vision.reason : undefined,
            });
          }
        }
      }
      const screenText = context.clampText(
        optionalString(req.body?.screenText, "screenText", ""),
        context.SCREEN_CONTEXT_MAX_CHARS,
      );
      const hasModelProfile = Object.prototype.hasOwnProperty.call(
        req.body || {},
        "modelProfile",
      );
      const modelProfile = hasModelProfile
        ? context.normalizeLlamaModelProfile(req.body?.modelProfile)
        : context.normalizeLlamaModelProfile(
            typeof context.getActiveModelProfile === "function"
              ? context.getActiveModelProfile()
              : "default",
          );
      const includeContext = req.body?.includeContext !== false;
      const world = optionalString(
        req.body?.ffxivWorld,
        "ffxivWorld",
        context.UNIVERSALIS_DEFAULT_WORLD,
      );
      // Tries each plugin's contributePromptContext in capabilities-array
      // order, first non-empty result wins (issue #108) -- each plugin's own
      // builder decides relevance, this just picks the first that answers.
      const webSources = [];
      const marketText = includeContext
        ? await context.contributePluginPromptContext(context.capabilities, input.text, {
            marketDataClient: context.marketDataClient,
            jobApplicationsStore: context.jobApplicationsStore,
            pluginSettingsStore: context.pluginSettingsStore,
            world,
            screenText,
            game: context.currentGame(),
            // #963: only a turn that says it was typed gets the longer
            // mid-game wiki wait; a spoken or unlabelled one keeps 5 s.
            typed: req.body?.source === "typed",
            sources: webSources,
          })
        : "";
      const assistantMode = optionalString(
        req.body?.assistantMode,
        "assistantMode",
        null,
      );
      const presetId = optionalString(req.body?.presetId, "presetId", null);
      // #675: the client's "think harder" (deep-thinking toggle): true thinks
      // this turn, false ends Mana's own deep thinking (Q12b).
      const replyMeta = {
        analysisUserMessage: transcript,
        analysisFiles,
        systemPatch: input.systemPatch,
        thinkHarder: typeof req.body?.thinkHarder === "boolean" ? req.body.thinkHarder : undefined,
        // #1426: the composer thinking level (off, low, medium, high, max).
        thinkLevel: typeof req.body?.thinkLevel === "string" ? req.body.thinkLevel : undefined,
        // #911: a spoken turn may run desktop actions mid-game.
        voice: req.body?.source === "voice",
      };
      const turn = image
        ? await prepareImageTurn(input.text, [image], modelProfile)
        : { text: input.text, images: [] };
      replyMeta.images = turn.images;
      const reply = await context.buildAssistantReply(
        turn.text,
        screenText,
        joinPromptParts(marketText, input.userPatch),
        modelProfile,
        sessionId,
        assistantMode,
        presetId,
        replyMeta,
      );
      let finalReply = reply;
      let finalSources = null;
      if (webSources.length > 0) {
        const verified = verifyAndFilterCitations(reply, webSources);
        finalReply = verified.text;
        finalSources = verified.sources.length > 0 ? verified.sources : null;
      }
      return res.json({
        reply: finalReply,
        ...(replyMeta.answerModel ? { answerModel: replyMeta.answerModel, cloudFallback: Boolean(replyMeta.cloudFallback) } : {}),
        ...(finalSources ? { sources: finalSources } : {}),
        ...(replyMeta.thought ? { thought: replyMeta.thought } : {}),
        ...(Array.isArray(replyMeta.planSteps) && replyMeta.planSteps.length ? { planSteps: replyMeta.planSteps } : {}),
        ...(Array.isArray(replyMeta.taskWidgets) && replyMeta.taskWidgets.length ? { taskWidgets: replyMeta.taskWidgets } : {}),
        ...(replyMeta.analysisOutputs ? { analysisOutputs: replyMeta.analysisOutputs } : {}),
        ttsConfigured: context.TTS_PROVIDER !== "none",
        ...(replyMeta.expression ? { expression: replyMeta.expression } : {}),
      });
    } catch (e) {
      if (e instanceof ValidationError) {
        return sendValidationError(res, e);
      }
      console.error(e);
      return res.status(500).json({ error: String(e) });
    }
  });

context.app.post("/reply/stream", async (req, res) => {
    res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    // #675: headers now, not at the first event -- a deep-thinking turn can
    // think ~25 s per request (tool rounds included) before it writes
    // anything, and the native launcher's HttpClient only waits its 100 s
    // default for the headers. Every outcome below is an event, never a
    // status code, so nothing needs the headers held back.
    res.flushHeaders();

    const turnCancellation = new AbortController();
    res.once("close", () => {
      if (!res.writableEnded) turnCancellation.abort();
    });
    const writeEvent = (event) => {
      if (!turnCancellation.signal.aborted) res.write(JSON.stringify(event) + "\n");
    };
    const thisMessage = ++messageNumber;

    try {
      const image =
        typeof req.body?.image === "string" && req.body.image.trim()
          ? req.body.image.trim()
          : null;
      // Issue #450: the clip-review hotkey sends several frames at once
      // instead of one -- runVisionReply already accepts an array, so this
      // is just accepting the plural shape too. Falls back to the single
      // `image` as a 1-item array when `images` isn't sent.
      const images = Array.isArray(req.body?.images)
        ? req.body.images
            .filter((img) => typeof img === "string" && img.trim())
            .map((img) => img.trim())
        : image
          ? [image]
          : [];
      const strictApproval = req.body?.requireDocumentApproval === true;
      if (strictApproval && !isLocalRestartRequest(req)) {
        writeEvent({ type: "final", error: LOCAL_DOCUMENT_ERROR });
        return res.end();
      }
      if (strictApproval && !presentsAdminKey(req, context.env)) {
        writeEvent({ type: "final", error: ADMIN_KEY_REQUIRED_ERROR });
        return res.end();
      }
      const desktopDocuments = strictApproval ? parseDesktopDocuments(req.body) : null;
      const rawDocuments = Array.isArray(req.body?.documents)
        ? req.body.documents
        : typeof req.body?.document === "string"
          ? [req.body.document]
          : [];
      const documents = desktopDocuments?.documents ?? rawDocuments
        .filter((d) => (typeof d === "string" && d.trim()) || (d && typeof d === "object" && d.path))
        .map((d) => (typeof d === "string" ? d.trim() : d.path.trim()));

      const hasAttachments = images.length > 0 || documents.length > 0;
      const transcript = hasAttachments
        ? optionalString(req.body?.text, "text", "")
        : requireString(req.body?.text, "text");

      if (!desktopDocuments && isRestartCommand(transcript)) {
        if (!context.hasRestartController(context.restartController)) {
          writeEvent({ type: "final", error: "restart controller is not configured" });
          return res.end();
        }
        const payload = context.restartController.buildAcceptedPayload();
        context.scheduleRestartAfterFinish(res, context.restartController);
        writeEvent({
          type: "final",
          reply: payload.message,
          restart: payload,
          ttsConfigured: false,
          changed: true,
        });
        return res.end();
      }

      const sessionId = desktopDocuments?.sessionId ?? optionalString(req.body?.sessionId, "sessionId", null);
      let approvedFiles;
      if (desktopDocuments) {
        if (!context.documentAccess) throw new Error('Document approval is unavailable');
        approvedFiles = await context.documentAccess.readApproved(
          documents,
          { sessionId, purpose: DESKTOP_DOCUMENT_PURPOSE },
          files => prepareDesktopFiles(documents, files, context.runWhisperAttachment, turnCancellation.signal, context.env),
        );
        if (turnCancellation.signal.aborted) return;
      }
      const approvedAudio = approvedFiles?.approvedAudio ?? [];
      const documentPaths = approvedFiles?.documentPaths ?? documents;
      const requestText = transcript || (approvedAudio.length ? "(shared attached audio)" : "");
      let turnAt;
      const input = await runInputHooks(
        requestText,
        optionalString(req.body?.source, "source", "typed"),
        sessionId,
        images.length > 0,
        (turn) => { turnAt = turn.at; },
      );
      if (input.reply) {
        const active = context.characters?.active?.();
        writeEvent({
          type: "final",
          reply: input.reply,
          ...(turnAt ? { turnAt } : {}),
          ttsConfigured: context.TTS_PROVIDER !== "none",
          changed: true,
          ...(active ? { character: active.id, characterName: active.name } : {}),
        });
        return res.end();
      }

      const analysisFiles = [];
      const attachmentSources = desktopDocuments ? createAttachmentSources() : null;
      if (documentPaths.length > 0) {
        input.text = await prepareDocumentTurn(input.text, documentPaths, sessionId, analysisFiles, approvedFiles?.approvedDocuments, attachmentSources);
      }
      if (approvedAudio.length) {
        const notes = approvedAudio.map(({ filename, text, segments }) => {
          attachmentSources?.addAudio(filename, segments);
          return `[Transcript from attached audio ${JSON.stringify(filename)}]\n${text}`;
        });
        input.text = joinPromptParts(...notes, input.text);
      }
      const attachmentPrompt = attachmentSources?.prompt();

      if (images.length) {
        if (typeof context.getVisionStatus === "function") {
          const vision = context.getVisionStatus();
          if (!vision || !vision.available) {
            writeEvent({
              type: "final",
              error: "no local vision model available",
              detail: vision ? vision.reason : undefined,
            });
            return res.end();
          }
        }
      }

      const screenText = context.clampText(
        optionalString(req.body?.screenText, "screenText", ""),
        context.SCREEN_CONTEXT_MAX_CHARS,
      );
      const hasModelProfile = Object.prototype.hasOwnProperty.call(
        req.body || {},
        "modelProfile",
      );
      const modelProfile = hasModelProfile
        ? context.normalizeLlamaModelProfile(req.body?.modelProfile)
        : context.normalizeLlamaModelProfile(
            typeof context.getActiveModelProfile === "function"
              ? context.getActiveModelProfile()
              : "default",
          );
      const includeContext = req.body?.includeContext !== false;
      const world = optionalString(
        req.body?.ffxivWorld,
        "ffxivWorld",
        context.UNIVERSALIS_DEFAULT_WORLD,
      );
      const webSources = [];
      const marketText = includeContext
        ? await context.contributePluginPromptContext(context.capabilities, input.text, {
            marketDataClient: context.marketDataClient,
            jobApplicationsStore: context.jobApplicationsStore,
            pluginSettingsStore: context.pluginSettingsStore,
            world,
            screenText,
            game: context.currentGame(),
            // #963: only a turn that says it was typed gets the longer
            // mid-game wiki wait; a spoken or unlabelled one keeps 5 s.
            typed: req.body?.source === "typed",
            sources: webSources,
          })
        : "";
      const assistantMode = optionalString(req.body?.assistantMode, "assistantMode", null);
      const presetId = optionalString(req.body?.presetId, "presetId", null);
      // #661: tool start/end events, so the native avatar can show she's
      // working while a tool runs.
      const replyMeta = {
        analysisUserMessage: requestText,
        analysisFiles,
        ...(attachmentPrompt ? { attachmentSources } : {}),
        systemPatch: input.systemPatch,
        // #1318: plus the step (description, kind, status, detail...).
        signal: turnCancellation.signal,
        onToolCall: (call) => writeEvent({ ...call, type: "tool" }),
        onTaskSteps: (steps) => writeEvent({ type: "task_steps", steps }),
        onTaskWidget: (taskId) => writeEvent({ type: "task_widget", taskId }),
        // #914: a relationship note she just made, for its chat line.
        onNoted: (noted) => writeEvent({ type: "noted", ...noted }),
        // #1354: reasoning tokens streamed separately so TTS never speaks them,
        // but the launcher can show a collapsed thought dropdown.
        onThought: (chunk) => {
          replyMeta.thought = (replyMeta.thought || "") + chunk;
          writeEvent({ type: "thought", text: chunk });
        },
        // #675: the client's "think harder" (deep-thinking toggle): true
        // thinks this turn, false ends Mana's own deep thinking (Q12b).
        thinkHarder: typeof req.body?.thinkHarder === "boolean" ? req.body.thinkHarder : undefined,
        // #1426: the composer thinking level (off, low, medium, high, max).
        thinkLevel: typeof req.body?.thinkLevel === "string" ? req.body.thinkLevel : undefined,
        // #911: a spoken turn may run desktop actions mid-game.
        voice: req.body?.source === "voice",
      };
      const turn = images.length
        ? await prepareImageTurn(input.text, images, modelProfile)
        : { text: input.text, images: [] };
      replyMeta.images = turn.images;

      // #914: every sentence/final event says which character is speaking,
      // so the launcher lip-syncs her avatar, speaks in her voice and labels
      // the chat. In group mode (not for image turns) she may not be the
      // active one.
      const group = images.length ? null : pickGroupSpeakers(input.text);
      const speaker = group ? group.first : context.characters?.active?.();
      const who = speaker ? { character: speaker.id, characterName: speaker.name } : {};
      const speakAs = (character, fn) => (group ? context.characters.speakAs(character.id, fn) : fn());
      let usedTools = false;
      const onToolCall = replyMeta.onToolCall;
      replyMeta.onToolCall = (call) => {
        usedTools = true;
        onToolCall(call);
      };

      const reply = await speakAs(speaker, () =>
        context.buildAssistantReply(
          turn.text,
          screenText,
          joinPromptParts(marketText, input.userPatch, attachmentPrompt),
          modelProfile,
          sessionId,
          assistantMode,
          presetId,
          replyMeta,
          // #623: emotion is the sentence's face tag, when the model gave one.
          (sentence, emotion) => {
            const text = attachmentPrompt ? stripAttachmentMarkers(sentence).trim() : sentence;
            if (text) writeEvent({ type: "sentence", text, ...(emotion ? { emotion } : {}), ...who });
          },
        ),
      );
      if (turnCancellation.signal.aborted) return;

      let finalReply = reply;
      let attachmentCitations = replyMeta.attachmentCitations;
      if (attachmentPrompt && !attachmentCitations) {
        const resolved = attachmentSources.resolve(finalReply);
        finalReply = resolved.reply;
        attachmentCitations = resolved.citations;
      }
      let finalSources = null;
      if (webSources.length > 0) {
        const verified = verifyAndFilterCitations(finalReply, webSources);
        finalReply = verified.text;
        finalSources = verified.sources.length > 0 ? verified.sources : null;
      }

      writeEvent({
        type: "final",
        reply: finalReply,
        ...(replyMeta.turnAt ? { turnAt: replyMeta.turnAt } : {}),
        ...(attachmentCitations?.length ? { attachmentCitations } : {}),
        ...(replyMeta.answerModel ? { answerModel: replyMeta.answerModel, cloudFallback: Boolean(replyMeta.cloudFallback) } : {}),
        ...(finalSources ? { sources: finalSources } : {}),
        ...(replyMeta.thought ? { thought: replyMeta.thought } : {}),
        ...(Array.isArray(replyMeta.planSteps) && replyMeta.planSteps.length ? { planSteps: replyMeta.planSteps } : {}),
        ...(Array.isArray(replyMeta.taskWidgets) && replyMeta.taskWidgets.length ? { taskWidgets: replyMeta.taskWidgets } : {}),
        ...(replyMeta.analysisOutputs ? { analysisOutputs: replyMeta.analysisOutputs } : {}),
        ttsConfigured: context.TTS_PROVIDER !== "none",
        changed: !replyMeta.streamedMatchesFinal,
        ...(replyMeta.expression ? { expression: replyMeta.expression } : {}),
        ...(replyMeta.emotion ? { emotion: replyMeta.emotion } : {}),
        // #675 Q12b: Mana's own deep thinking is on (the Think button lights).
        deepThinking: replyMeta.deepThinking === true,
        ...who,
      });

      // #914: her sister's short reaction, as more events on the same
      // stream (a sentence and a second final). Skipped once I've typed
      // again or the client has gone.
      if (group) {
        lastSpeakerId = group.first.id;
        if (
          typeof context.buildGroupReaction === "function" &&
          wantsGroupReaction(replyMeta, usedTools, reply) &&
          thisMessage === messageNumber &&
          !res.destroyed
        ) {
          const reaction = await speakAs(group.second, () =>
            context.buildGroupReaction({ sessionId, userText: input.text, sister: group.first, reply }),
          ).catch((e) => {
            console.warn("Group reaction failed:", e?.message || e);
            return "";
          });
          if (reaction && thisMessage === messageNumber) {
            lastSpeakerId = group.second.id;
            // Her own turn in the history, with no user line.
            let reactionAt;
            speakAs(group.second, () => context.recordChatTurn(sessionId, "", reaction, ({ at }) => { reactionAt = at; }));
            const theirs = { character: group.second.id, characterName: group.second.name };
            writeEvent({ type: "sentence", text: reaction, ...theirs });
            writeEvent({
              type: "final", reply: reaction, ttsConfigured: context.TTS_PROVIDER !== "none", changed: false,
              ...(reactionAt ? { turnAt: reactionAt } : {}), ...theirs,
            });
          }
        }
      }
      return res.end();
    } catch (e) {
      if (turnCancellation.signal.aborted) return;
      if (e instanceof ValidationError || e instanceof DocumentApprovalError || e instanceof AudioAttachmentError) {
        writeEvent({ type: "final", error: e.message });
        return res.end();
      }
      console.error(e);
      writeEvent({ type: "final", error: String(e) });
      return res.end();
    }
  });

context.app.post("/transcribe", context.upload.single("file"), async (req, res) => {
    try {
      requireFile(req.file, "file");
      console.log("Got file upload:", req.file);
      const { tmpPath, audioPath } = context.normalizeUploadedAudio(req.file);

      console.log(
        "audioPath ->",
        audioPath,
        "exists=",
        context.fs.existsSync(audioPath),
        "size=",
        context.fs.existsSync(audioPath) ? context.fs.statSync(audioPath).size : 0,
      );
      const transcript = await context.runWhisper(audioPath);
      context.cleanupUploadedAudio(tmpPath, audioPath);

      const sessionId = optionalString(req.body?.sessionId, "sessionId", null);
      const input = await runInputHooks(transcript, "voice", sessionId, false);
      if (input.reply) {
        return res.json({
          transcript,
          reply: input.reply,
          ttsConfigured: context.TTS_PROVIDER !== "none",
        });
      }

      // Same generic plugin prompt-context chain /reply uses (issue #108).
      // No screenText/ffxivWorld here since /transcribe has no OCR or
      // per-request world override -- UNIVERSALIS_DEFAULT_WORLD covers it.
      const marketText = await context.contributePluginPromptContext(
        context.capabilities,
        input.text,
        {
          marketDataClient: context.marketDataClient,
          jobApplicationsStore: context.jobApplicationsStore,
          pluginSettingsStore: context.pluginSettingsStore,
          world: context.UNIVERSALIS_DEFAULT_WORLD,
          screenText: "",
          game: context.currentGame(),
        },
      );
      const assistantMode = optionalString(
        req.body?.assistantMode,
        "assistantMode",
        null,
      );
      const presetId = optionalString(req.body?.presetId, "presetId", null);
      const replyMeta = { systemPatch: input.systemPatch, voice: true };
      const reply = await context.buildAssistantReply(
        input.text,
        "",
        joinPromptParts(marketText, input.userPatch),
        "default",
        sessionId,
        assistantMode,
        presetId,
        replyMeta,
      );

      return res.json({
        transcript,
        reply,
        ttsConfigured: context.TTS_PROVIDER !== "none",
        ...(replyMeta.expression ? { expression: replyMeta.expression } : {}),
      });
    } catch (e) {
      if (e instanceof ValidationError) {
        return sendValidationError(res, e);
      }
      console.error(e);
      return res.status(500).json({ error: String(e) });
    }
  });
  return { warnIfSessionless };
}

module.exports = { registerChatRoutes };
