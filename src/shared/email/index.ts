// Public entry point of the read-only Email module (Node-only: node:tls, node:child_process).
// Used by the Electron main process and the MCP server. The renderer imports only model.ts and
// sanitize.ts.
export * from './model.ts'
export { sanitizeEmailHtml, emailSrcDoc, countRemoteImages } from './sanitize.ts'
export {
  ImapClient,
  ImapError,
  ImapReadOnlyError,
  assertReadOnly,
  splitResponse,
  tokenize,
  uidSet,
  quote,
  type ImapValue,
  type ImapConnectOptions
} from './imap.ts'
export {
  decodeWords,
  decodeQuotedPrintable,
  decodeTransfer,
  decodeCharset,
  parseBodyStructure,
  parseEnvelope,
  bodyParts,
  htmlToText,
  makePreview,
  type MimePart
} from './mime.ts'
export {
  DpapiCredentialStore,
  MemoryCredentialStore,
  defaultEmailDir,
  type CredentialStore,
  type EmailCredentials
} from './credentials.ts'
export { EmailService, EmailError, imapServerFromEnv, normalizeAccountInput, parseInternalDate } from './service.ts'
