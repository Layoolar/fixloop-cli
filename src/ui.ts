import * as p from "@clack/prompts";

// Everything the setup asks or prints goes through this, so tests can script the answers.

export interface Choice<T> {
  value: T;
  label: string;
  hint?: string;
}

export interface Ui {
  intro(title: string): void;
  outro(message: string): void;
  info(message: string): void;
  success(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  note(body: string, title?: string): void;
  text(o: { message: string; initial?: string; placeholder?: string; validate?: (v: string) => string | undefined }): Promise<string>;
  secret(o: { message: string; validate?: (v: string) => string | undefined }): Promise<string>;
  select<T>(o: { message: string; options: Choice<T>[]; initial?: T }): Promise<T>;
  multiselect<T>(o: { message: string; options: Choice<T>[]; initial?: T[]; required?: boolean }): Promise<T[]>;
  confirm(o: { message: string; initial?: boolean }): Promise<boolean>;
  spin<T>(message: string, fn: () => Promise<T>, done?: (v: T) => string): Promise<T>;
}

export class CancelledError extends Error {
  constructor() {
    super("cancelled");
  }
}

function unwrap<T>(v: T): Exclude<T, symbol> {
  if (p.isCancel(v)) throw new CancelledError();
  return v as Exclude<T, symbol>;
}

export const terminalUi: Ui = {
  intro: (t) => p.intro(t),
  outro: (m) => p.outro(m),
  info: (m) => p.log.info(m),
  success: (m) => p.log.success(m),
  warn: (m) => p.log.warn(m),
  error: (m) => p.log.error(m),
  note: (b, t) => p.note(b, t),
  text: async (o) =>
    unwrap(await p.text({ message: o.message, initialValue: o.initial, placeholder: o.placeholder, validate: o.validate ? (v) => o.validate!(v ?? "") : undefined })),
  secret: async (o) => unwrap(await p.password({ message: o.message, validate: o.validate ? (v) => o.validate!(v ?? "") : undefined })),
  select: async <T>(o: { message: string; options: Choice<T>[]; initial?: T }) =>
    unwrap(await p.select<T>({ message: o.message, initialValue: o.initial, options: o.options as never })) as T,
  multiselect: async <T>(o: { message: string; options: Choice<T>[]; initial?: T[]; required?: boolean }) =>
    unwrap(await p.multiselect<T>({ message: o.message, initialValues: o.initial, required: o.required ?? true, options: o.options as never })) as T[],
  confirm: async (o) => unwrap(await p.confirm({ message: o.message, initialValue: o.initial ?? true })),
  spin: async (message, fn, done) => {
    const s = p.spinner();
    s.start(message);
    try {
      const v = await fn();
      s.stop(done ? done(v) : message);
      return v;
    } catch (err) {
      s.error(message);
      throw err;
    }
  },
};
