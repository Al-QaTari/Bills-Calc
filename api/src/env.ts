export interface Env {
  GOOGLE_CLIENT_ID: string;
  /** "1" opens account creation; anything else and the Worker refuses to create an account. */
  MULTI_ACCOUNT_ENABLED: string;
  ALLOWED_ORIGINS: string;
  SESSION_SECRET: string;
  /** His Google subject id: the one identity that may always sign in. */
  ADMIN_GOOGLE_SUB?: string;
  DB?: Hyperdrive;
  SERVICE_VERSION?: string;
  /**
   * Fine-grained GitHub token, Actions: write on the Bills-Calc repository only.
   * Absent is a normal state: /v1/admin/scrape then refuses with an honest error.
   */
  GITHUB_DISPATCH_TOKEN?: string;
  /** owner/repo holding the scrape workflow. Defaults to Al-QaTari/Bills-Calc. */
  GITHUB_REPO?: string;
}
