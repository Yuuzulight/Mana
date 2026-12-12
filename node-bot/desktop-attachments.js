const path = require('node:path');
const formats = require('../plugins/document-reader/attachment-formats.json');
const { ValidationError, requireString } = require('./request-validation');
const { AudioAttachmentError, detectAudioContainer, transcribeAudioAttachment } = require('./chat-audio-attachment');

const desktopAudioExtensions = new Set(formats.audioExtensions);
const desktopDocumentExtensions = new Set([...formats.documentExtensions, ...formats.utf8TextExtensions]);
const extensionOf = filePath => path.extname(filePath).slice(1).toLowerCase();
const isAudioAttachment = filePath => desktopAudioExtensions.has(extensionOf(filePath));

function parseDesktopDocuments(body, { maxFiles = 8 } = {}) {
  const sessionId = requireString(body?.sessionId, 'sessionId');
  if (sessionId.length > 256) throw new ValidationError('Invalid document approval scope');
  if (!Array.isArray(body?.documents) || !body.documents.length || body.documents.length > maxFiles) {
    throw new ValidationError(`Attach between 1 and ${maxFiles} files.`);
  }
  const documents = body.documents.map(value => {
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
  if (unique.filter(isAudioAttachment).length > 2) {
    throw new ValidationError('Attach at most two audio files per message.');
  }
  return { documents: unique, sessionId };
}

async function prepareDesktopFile(filePath, file, {
  runWhisper, signal, env, includePreview = false, labelAudioSpeakers = false, identifySpeaker, transcribe = transcribeAudioAttachment,
} = {}) {
  const extension = extensionOf(filePath);
  if (desktopAudioExtensions.has(extension)) {
    if (extensionOf(file.filename) !== extension) {
      throw new AudioAttachmentError('The attached audio file does not match its format.');
    }
    const result = await transcribe(file, {
      runWhisper, signal, env, ...(includePreview ? { includePreview } : {}),
      ...(labelAudioSpeakers ? { labelAudioSpeakers, identifySpeaker } : {}),
    });
    return { audio: { filename: file.filename, sourceLabel: file.sourceLabel, ...result } };
  }
  if (isAudioAttachment(file.filename) || detectAudioContainer(file.buffer)) {
    throw new AudioAttachmentError('Use a WAV, MP3, or M4A extension for audio attachments.');
  }
  return { document: file };
}

module.exports = { isAudioAttachment, parseDesktopDocuments, prepareDesktopFile };
