const rateLimit = require('express-rate-limit');
const { isLocalRestartRequest, presentsAdminKey } = require('../admin-key');
const { AudioAttachmentError, withAudioAttachmentPcm } = require('../chat-audio-attachment');
const { DiarizationError } = require('../audio-diarization');
const { DocumentApprovalError } = require('../document-access');
const { isAudioAttachment, parseDesktopDocuments } = require('../desktop-attachments');
const { VoiceProfileError } = require('../local-voice-profile');
const { ValidationError } = require('../request-validation');

const limiter = rateLimit({ windowMs: 60000, limit: 15, standardHeaders: true, legacyHeaders: false });
const scope = { sessionId: 'own-voice-enrollment', purpose: 'own voice enrollment' };

function registerVoiceProfileRoutes(app, { profile, documentAccess, env = process.env, normalize = withAudioAttachmentPcm }) {
  function requireLocalAdmin(req, res, next) {
    res.set('Cache-Control', 'no-store');
    if (!isLocalRestartRequest(req)) return res.status(403).json({ error: 'Voice enrollment is only available from this PC.' });
    if (!presentsAdminKey(req, env)) return res.status(401).json({ error: 'Local admin authorization is required.' });
    next();
  }

  app.get('/voice-profile', requireLocalAdmin, limiter, async (_req, res) => {
    res.json(await profile.status());
  });

  app.delete('/voice-profile', requireLocalAdmin, limiter, async (_req, res) => {
    try {
      await profile.clear();
      res.json({ enrolled: false });
    } catch {
      res.status(500).json({ error: 'Could not remove the local voice profile.' });
    }
  });

  app.post('/voice-profile/enroll', requireLocalAdmin, limiter, async (req, res) => {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    res.once('close', cancel);
    try {
      const { documents } = parseDesktopDocuments({
        documents: [req.body?.filePath], sessionId: scope.sessionId,
      });
      if (!isAudioAttachment(documents[0])) throw new ValidationError('Choose a WAV, MP3, or M4A recording of only your voice.');
      const approval = await documentAccess.preflight(documents, scope);
      if (approval.status === 'pending') return res.json(approval);
      await documentAccess.readApproved(documents, scope, ([file]) => normalize(
        file,
        { signal: controller.signal, env },
        ({ wavPath, durationMs }) => profile.enroll(wavPath, durationMs, controller.signal),
      ));
      if (!controller.signal.aborted) return res.json({ status: 'enrolled' });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof DocumentApprovalError) return res.status(409).json({ error: error.message });
      if (error instanceof ValidationError || error instanceof AudioAttachmentError ||
          error instanceof VoiceProfileError || error instanceof DiarizationError) {
        return res.status(400).json({ error: error.message });
      }
      return res.status(500).json({ error: 'Could not save the local voice profile.' });
    } finally {
      res.off('close', cancel);
    }
  });
}

module.exports = { registerVoiceProfileRoutes };
