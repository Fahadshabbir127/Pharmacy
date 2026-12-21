/**
 * Module 9 DATA-001: fixed audit texts for backup-password events that happen after the request that caused them
 * (a save that could not be confirmed and is settled later by its late answer). Fixed texts only: never the password,
 * never anything derived from it.
 */
export const LATE_SETTLEMENT_AUDIT = Object.freeze({
  STORED: Object.freeze({
    action: 'BACKUP_PASSWORD_LATE_CONFIRMED',
    description: 'A delayed backup password save was confirmed; the new backup password is in effect',
  }),
  FAILED: Object.freeze({
    action: 'BACKUP_PASSWORD_LATE_FAILED',
    description: 'A delayed backup password save failed; the previous backup password setting is in effect',
  }),
} as const);

/** the audit entry for a late settlement */
export function lateSettlementAudit(outcome: 'STORED' | 'FAILED'): { action: string; description: string } {
  return outcome === 'STORED' ? LATE_SETTLEMENT_AUDIT.STORED : LATE_SETTLEMENT_AUDIT.FAILED;
}
