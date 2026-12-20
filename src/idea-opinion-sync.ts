import { createHash } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";

// Match the game's Discord import, including its UTF-16 length limit.
export function gameOpinion(text: string) {
  const value = text.trim();
  if (value.length <= 1000) return value;
  const prefix = value.slice(0, 999).replace(/[\uD800-\uDBFF]$/, "");
  return prefix.trimEnd() + "…";
}

function fingerprint(content: string) {
  return createHash("sha256").update(content).digest("hex");
}

export class IdeaOpinionSync {
  private saved = new Map<string, string>();
  private pending = new Map<string, Promise<boolean>>();
  private timer?: NodeJS.Timeout;

  constructor(private readonly file?: string) {
    if (!file) return;
    try {
      const entries = JSON.parse(readFileSync(file, "utf8"));
      this.saved = new Map(Object.entries(entries));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn("[ideas] Nie udało się odczytać stanu opinii.");
      }
    }
  }

  matches(id: string, text: string) {
    return this.saved.get(id) === fingerprint(gameOpinion(text));
  }

  // A Discord event can arrive while the five-minute scan handles the same ID.
  // Serialize edits and remember only the version acknowledged by the game.
  async send(
    id: string,
    text: string,
    deliver: (content: string) => Promise<boolean>
  ) {
    const content = gameOpinion(text);
    if (!content) return false;
    const previous = this.pending.get(id);
    const task = (async () => {
      if (previous) await previous.catch(() => false);
      const hash = fingerprint(content);
      if (this.saved.get(id) === hash) return true;
      if (!(await deliver(content))) return false;
      this.saved.set(id, hash);
      this.scheduleSave();
      return true;
    })();
    this.pending.set(id, task);
    try {
      return await task;
    } finally {
      if (this.pending.get(id) === task) this.pending.delete(id);
    }
  }

  forget(id: string) {
    if (this.saved.delete(id)) this.scheduleSave();
  }

  private scheduleSave() {
    if (!this.file || this.timer) return;
    this.timer = setTimeout(() => this.flush(), 1000);
    this.timer.unref();
  }

  flush() {
    if (!this.file || !this.timer) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    try {
      const temp = this.file + ".tmp";
      writeFileSync(temp, JSON.stringify(Object.fromEntries(this.saved)), {
        mode: 0o600,
      });
      renameSync(temp, this.file);
    } catch {
      console.warn("[ideas] Nie udało się zapisać stanu opinii.");
    }
  }
}
