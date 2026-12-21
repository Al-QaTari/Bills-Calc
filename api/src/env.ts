export interface Env {
  GOOGLE_CLIENT_ID: string;
  /**
   * The brake on the customer surface, not the switch. "0" forces the gate shut
   * whatever the database says; anything else lets the `multi_account_enabled`
   * row in app_settings decide (sql/039, src/gate.ts). Ships "1".
   */
  MULTI_ACCOUNT_ENABLED: string;
  ALLOWED_ORIGINS: string;
  /**
   * "1" puts the whole API in read-only mode: reads keep working, every write is
   * refused with read_only_mode. The emergency brake (src/read-only.ts).
   */
  READ_ONLY_MODE?: string;
  /**
   * "development" is the only value that changes behaviour, and it only relaxes the
   * session cookie so a local http server can hold one: the unprefixed `session`
   * name without Secure. Anything else - absent, "production", a typo - is treated
   * as production, because the safe reading of a missing setting is the strict one.
   */
  APP_ENV?: string;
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
   * The shared secret the Pages proxy sends as `x-bills-proxy-token` next to the
   * visitor's address in `x-bills-client-ip` (src/client-address.ts). Unset means
   * the Worker keeps keying on cf-connecting-ip, which behind the proxy puts every
   * visitor in one bucket.
   */
  PROXY_TOKEN?: string;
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
  /** Transitional: accept the webhook secret in the path until it is re-registered. */
  TELEGRAM_ALLOW_PATH_SECRET?: string;
  /**
   * The Upstash Redis REST endpoint and token, the same database the Python side
   * uses. Both absent is a normal state: the API then caches nothing.
   */
  UPSTASH_REDIS_REST_URL?: string;
  UPSTASH_REDIS_REST_TOKEN?: string;
}
