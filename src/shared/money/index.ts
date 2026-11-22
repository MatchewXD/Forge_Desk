// Public entry point of the money module (Node-only: node:sqlite, node:crypto, child_process).
// Used by the Electron main process and (read-only, only when enabled) the MCP server.
// The renderer imports only model.ts.
export * from './model.ts'
export { MoneyRepository, MoneyError, MONEY_SCHEMA_VERSION } from './repository.ts'
export { MoneyService, type MoneyServiceOptions } from './service.ts'
export { MemorySecretStore, WindowsCredentialStore, SECRET_ACCESS_URL, SECRET_DATA_KEY, type SecretStore } from './secrets.ts'
export {
  claimAccessUrl,
  decodeSetupToken,
  fetchAccountSet,
  fetchStartDate,
  isInformationalNotice,
  splitSimplefinErrors,
  SIMPLEFIN_MAX_DAYS,
  SIMPLEFIN_WINDOW_DAYS,
  REFRESH_OVERLAP_DAYS,
  parseAccountSet,
  isBusinessAccount,
  scrub,
  SimplefinError,
  type MoneyFetch,
  type SfinAccount,
  type SfinAccountSet
} from './simplefin.ts'
export { parseBankCsv, parseCsv, parseCsvDate, CsvError, type ParsedCsv, type CsvRow } from './csv.ts'
export { defaultMoneyPath, encryptBlob, decryptBlob, readSnapshot, writeSnapshot, MoneyCryptoError, type MoneySnapshot } from './store.ts'
export {
  addDays,
  addMonths,
  belongsTo,
  classifyGaps,
  daysBetween,
  detectRecurring,
  nextCharge,
  rollForward,
  similarAmount,
  suggestCategory,
  FREQUENCY_RULES,
  type ChargeInput
} from './recurring.ts'
export { getMoneyAiAccess, setMoneyAiAccess, moneySummaryForAi, MONEY_AI_ACCESS_KEY } from './ai-access.ts'
