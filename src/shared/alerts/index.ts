// Public entry point of the phone alerts module (Forge #315). Node-only (service.ts uses the DB and
// fetch). The renderer imports only model.ts.
export * from './model.ts'
export {
  AlertService,
  ntfySender,
  ALERTS_SETTINGS_KEY,
  ALERTS_STATE_KEY,
  ALERTS_CREDENTIAL_TARGET,
  type AlertSender,
  type AlertServiceOptions,
  type FlushResult,
  type ScanResult
} from './service.ts'
