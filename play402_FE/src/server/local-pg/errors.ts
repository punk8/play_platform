export class LocalStorageError extends Error {
  constructor(public readonly code: 'CONFIG_INVALID' | 'SESSION_CLOSED' | 'STORAGE_FAILURE' |
    'WRITE_OUTCOME_UNKNOWN' | 'CAPACITY_EXCEEDED' | 'MIGRATION_MISMATCH', message: string) {
    super(message);
    this.name = 'LocalStorageError';
  }
}
