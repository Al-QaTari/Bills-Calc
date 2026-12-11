export interface Env {
  GOOGLE_CLIENT_ID: string;
  /** "1" opens account creation; anything else and the Worker refuses to create an account. */
  MULTI_ACCOUNT_ENABLED: string;
  ALLOWED_ORIGINS: string;
  SESSION_SECRET: string;
  /** His Google subject id: the one identity that may always sign in. */
  ADMIN_GOOGLE_SUB?: string;
  /** "1" exposes POST /v1/auth/verify, the build-time probe. Never set in production. */
  DEBUG_VERIFY?: string;
  DB?: Hyperdrive;
  SERVICE_VERSION?: string;
}
