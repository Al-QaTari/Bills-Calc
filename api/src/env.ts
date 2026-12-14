export interface Env {
  GOOGLE_CLIENT_ID: string;
  /** "1" opens account creation; anything else and the Worker refuses to create an account. */
  MULTI_ACCOUNT_ENABLED: string;
  ALLOWED_ORIGINS: string;
  SESSION_SECRET: string;
  SESSION_KID?: string;
  PREVIOUS_SESSION_SECRET?: string;
  PREVIOUS_SESSION_KID?: string;
  SECRET_CODE?: string;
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
  /**
   * BotFather token for the notification bot. Absent is a normal state:
   * /v1/admin/telegram/send then answers 503 instead of pretending to send.
   */
  TELEGRAM_BOT_TOKEN?: string;
  /** The bot's @username, without the @: what the link button opens. */
  TELEGRAM_BOT_USERNAME?: string;
  /** Compared with the secret Telegram calls the webhook with. */
  TELEGRAM_WEBHOOK_SECRET?: string;
  /**
   * The Upstash Redis REST endpoint and token, the same database the Python side
   * uses. Both absent is a normal state: the API then caches nothing.
   */
  UPSTASH_REDIS_REST_URL?: string;
  UPSTASH_REDIS_REST_TOKEN?: string;
}
