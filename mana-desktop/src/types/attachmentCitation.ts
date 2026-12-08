interface AttachmentCitationExcerpt {
  id: string;
  filename: string;
  excerpt: string;
}

export type AttachmentCitation = AttachmentCitationExcerpt & (
  | { kind: "pdf"; page: number; pageText?: string }
  | { kind: "audio"; startMs: number; endMs: number; previewId?: string }
);
