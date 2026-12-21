import { stripVTControlCharacters } from "node:util";
import {
  type Cause,
  Effect,
  type LogLevel as EffectLogLevel,
  Layer,
  Logger,
  References,
} from "effect";
import pc from "picocolors";
import { type DestinationStream, type LevelWithSilent, pino } from "pino";
import type { Prettify } from "../types/utils.js";
import { formatEta } from "../utils/format.js";
import { describeError, getErrorSpec, isViemError } from "./errors.js";

export type LogMode = "pretty" | "json";
export type LogLevel = Prettify<LevelWithSilent>;

/**
 * The structured message of a log.
 *
 * @example
 * ```ts
 * yield* Effect.logInfo({ msg: "Indexed block", chain: "mainnet", number: 1 });
 * // Only print `chain` in pretty mode
 * yield* Effect.logInfo({ msg: "Indexed block", chain: "mainnet", number: 1 }, ["chain"]);
 * // Add `action=migrate` to each log
 * yield* migrate.pipe(Effect.annotateLogs({ action: "migrate" }));
 * ```
 */
export type LogMessage = {
  msg: string;
  duration?: number;
  error?: unknown;
} & Record<string, unknown>;

export type SerializedError = {
  name: string;
  message: string;
  /** The `_tag` of a Ponder error. */
  tag?: string;
  /** The SQLSTATE, JSON-RPC, or system error code. */
  code?: string | number;
  /** The HTTP status. */
  status?: number;
  /** The user stack, or the raw stack of an unknown error. */
  stack?: string;
  where?: string;
  meta?: string;
  cause?: SerializedError;
};

type Log = {
  // Pino properties
  level: 60 | 50 | 40 | 30 | 20 | 10;
  time: number;
  msg: string;
  duration?: number;
  error?: SerializedError;
} & Record<string, unknown>;

const PRINT_KEYS = "PRINT_KEYS";
const INTERNAL_KEYS = [
  "level",
  "time",
  "msg",
  "duration",
  "error",
  "chain_id",
  PRINT_KEYS,
];

const minimumLogLevels = {
  silent: "None",
  fatal: "Fatal",
  error: "Error",
  warn: "Warn",
  info: "Info",
  debug: "Debug",
  trace: "Trace",
} as const satisfies Record<LogLevel, EffectLogLevel.LogLevel>;

const pinoLevels = {
  Fatal: "fatal",
  Error: "error",
  Warn: "warn",
  Info: "info",
  Debug: "debug",
  Trace: "trace",
} as const satisfies Record<EffectLogLevel.Severity, LevelWithSilent>;

const MAX_CAUSE_DEPTH = 16;

const formatHeader = (name: string, message: string): string =>
  message !== "" ? `${name}: ${message}` : name;

/** The stack of `error` without its embedded `caused by:` sections, under a header line. */
const formatRawStack = (
  name: string,
  message: string,
  rawStack: string,
): string | undefined => {
  const lines = rawStack.split("\n");
  const firstFrameIndex = lines.findIndex((line) => /^\s+at /.test(line));
  if (firstFrameIndex === -1) return undefined;

  const frameLines: string[] = [];
  for (let i = firstFrameIndex; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^caused by:/i.test(line)) break;
    frameLines.push(line);
  }
  if (frameLines.length === 0) return undefined;
  return `${formatHeader(name, message)}\n${frameLines.join("\n")}`;
};

/** Serialize an error and its causes; only user stacks and unknown errors print a stack. */
export const serializeError = (
  error: unknown,
  seen = new Set<unknown>(),
  depth = 0,
  suppressRawStack = false,
): SerializedError => {
  try {
    return serializeNode(error, seen, depth, suppressRawStack);
  } catch (e) {
    return {
      name: "Error",
      message: `[Unserializable error: ${e instanceof Error ? e.message : "unknown"}]`,
    };
  }
};

const serializeNode = (
  error: unknown,
  seen: Set<unknown>,
  depth: number,
  suppressRawStack: boolean,
): SerializedError => {
  if (typeof error !== "object" || error === null) {
    return { name: "Error", message: String(error) };
  }
  if (seen.has(error)) return { name: "Error", message: "[Circular]" };
  if (depth > MAX_CAUSE_DEPTH) {
    return { name: "Error", message: "[More causes not shown]" };
  }
  seen.add(error);

  const e = error as Record<string, unknown>;
  const name =
    typeof e.name === "string" && e.name !== ""
      ? e.name
      : typeof e._tag === "string" && e._tag !== ""
        ? e._tag
        : "Error";
  let code =
    typeof e.code === "string" || typeof e.code === "number"
      ? e.code
      : undefined;
  let status = typeof e.status === "number" ? e.status : undefined;
  const tag = typeof e._tag === "string" ? e._tag : undefined;
  let message = describeError(error);
  // Note: An `AggregateError` from a failed connection has an empty message.
  if (message === "" && Array.isArray(e.errors)) {
    message = e.errors.map(describeError).join("; ");
  }
  if (message === "" && code !== undefined) message = String(code);

  // Note: Driver and socket errors print no stack under an I/O boundary error, but bugs do.
  const isBug =
    ["TypeError", "RangeError", "ReferenceError"].includes(name) &&
    code === undefined &&
    e.cause === undefined;

  const spec = getErrorSpec(error);
  let stack: string | undefined;
  if (typeof e.userStack === "string" && e.userStack !== "") {
    stack = e.userStack;
  } else if (
    (suppressRawStack && isBug === false) ||
    spec !== undefined ||
    (isViemError(error) && depth > 0)
  ) {
    stack = undefined;
  } else if (typeof e.stack === "string" && e.stack !== "") {
    stack = formatRawStack(name, message, e.stack);
  }

  const where =
    typeof e.where === "string" && e.where !== "" ? e.where : undefined;

  let meta: string | undefined;
  if (Array.isArray(e.meta)) {
    const joined = e.meta
      .filter((m): m is string => typeof m === "string" && m !== "")
      .join("\n");
    if (joined !== "") meta = joined;
  } else if (typeof e.meta === "string" && e.meta !== "") {
    meta = e.meta;
  }

  // Note: The message of a viem error includes the details of its viem causes.
  let next = e.cause;
  if (isViemError(error)) {
    while (isViemError(next)) next = (next as { cause?: unknown }).cause;
  }

  let cause: SerializedError | undefined;
  if (next !== undefined) {
    const serializedCause = serializeError(
      next,
      seen,
      depth + 1,
      suppressRawStack || spec?.ioBoundary === true,
    );
    const isRedundant =
      serializedCause.stack === undefined &&
      serializedCause.where === undefined &&
      serializedCause.meta === undefined &&
      serializedCause.message !== "" &&
      (message === serializedCause.message ||
        message.includes(`: ${serializedCause.message}`));
    if (isRedundant) {
      code ??= serializedCause.code;
      status ??= serializedCause.status;
    }
    cause = isRedundant ? serializedCause.cause : serializedCause;
  }

  return {
    name,
    message,
    ...(tag !== undefined ? { tag } : {}),
    ...(code !== undefined ? { code } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(stack !== undefined ? { stack } : {}),
    ...(where !== undefined ? { where } : {}),
    ...(meta !== undefined ? { meta } : {}),
    ...(cause !== undefined ? { cause } : {}),
  };
};

/** Format a {@link SerializedError} and its `cause` chain for pretty console logs. */
export const formatSerializedError = (
  error: SerializedError,
  color: boolean,
  isCause = false,
): string => {
  const parts: string[] = [];
  const prefix = isCause ? "caused by: " : "";

  const body =
    error.stack !== undefined
      ? color
        ? error.stack
        : stripVTControlCharacters(error.stack)
      : formatHeader(error.name, error.message);

  parts.push(`${prefix}${body}`);

  if (error.where !== undefined) {
    parts.push(`where: ${error.where}`);
  }

  if (error.cause !== undefined) {
    parts.push(formatSerializedError(error.cause, color, true));
  }

  if (error.meta !== undefined) {
    parts.push(error.meta);
  }

  return parts.join("\n");
};

/**
 * Create a logger that writes Effect logs with Ponder's format.
 *
 * @dev The first message of a log is a {@link LogMessage}, and the optional
 * second message is the keys to print in pretty mode. Log annotations are
 * written before the message keys, like pino child bindings.
 */
export function createLogger({
  level,
  mode = "pretty",
  write,
  color = pc.isColorSupported,
}: {
  level: LogLevel;
  mode?: LogMode;
  /** Where each line is written, `console.log` in pretty mode by default. */
  write?: (line: string) => void;
  color?: boolean;
}): Logger.Logger<unknown, void> {
  const stream: DestinationStream = {
    write(logString: string) {
      const log = JSON.parse(logString) as Log;
      (write ?? console.log)(format(log, color));
    },
  };

  const errorSerializer = (error: unknown) => serializeError(error);

  let logger: pino.Logger;
  /** The time of the log being written, from the `Clock` of its fiber. */
  let time = 0;
  const timestamp = () => `,"time":${time}`;

  if (mode === "pretty") {
    logger = pino(
      {
        level,
        serializers: { error: errorSerializer },
        // Removes "pid" and "hostname" properties from the log.
        base: undefined,
        timestamp,
      },
      stream,
    );
  } else {
    const pinoOptions = {
      level,
      serializers: { error: errorSerializer },
      // Removes "pid" and "hostname" properties from the log.
      base: undefined,
      timestamp,
    };
    logger =
      write !== undefined
        ? pino(pinoOptions, {
            write(logString: string) {
              write(logString);
            },
          })
        : pino(pinoOptions);
  }

  return Logger.make(({ message, logLevel, cause, fiber, date }) => {
    if (logLevel === "All" || logLevel === "None") return;
    time = date.getTime();

    const [first, printKeys] = message as [unknown, string[] | undefined];

    let options: Record<string, unknown> =
      typeof first === "object" && first !== null
        ? (first as Record<string, unknown>)
        : { msg: String(first) };

    if (options.error === undefined && cause.reasons.length > 0) {
      options = { ...options, error: causeError(cause) };
    }

    const annotations = fiber.getRef(References.CurrentLogAnnotations);
    for (const _ in annotations) {
      options = { ...annotations, ...options };
      break;
    }

    if (mode === "pretty" && Array.isArray(printKeys)) {
      options = { ...options, [PRINT_KEYS]: printKeys };
    }

    logger[pinoLevels[logLevel]](options);
  });
}

const causeError = (cause: Cause.Cause<unknown>): unknown => {
  const reason =
    cause.reasons.find((r) => r._tag !== "Interrupt") ?? cause.reasons[0]!;
  if (reason._tag === "Fail") return reason.error;
  if (reason._tag === "Die") return reason.defect;
  return new Error("Interrupted");
};

/**
 * Layer that writes logs with Ponder's format at `level` and above.
 */
export const layerLogger = (options: {
  level: LogLevel;
  mode?: LogMode;
}): Layer.Layer<never> =>
  Layer.mergeAll(
    Logger.layer([createLogger(options)]),
    Layer.succeed(References.MinimumLogLevel, minimumLogLevels[options.level]),
  );

/**
 * Write a log from a callback outside a fiber, such as an event handler.
 */
export type LogUnsafe = (log: Effect.Effect<void>) => void;

/**
 * Capture the loggers and log annotations of the current fiber for callbacks
 * outside a fiber. Logs are written synchronously.
 */
export const makeLogUnsafe: Effect.Effect<LogUnsafe> = Effect.map(
  Effect.context<never>(),
  (context) => Effect.runSyncWith(context),
);

/**
 * Layer that discards logs.
 */
export const layerNoopLogger: Layer.Layer<never> = Layer.mergeAll(
  Logger.layer([]),
  Layer.succeed(References.MinimumLogLevel, "None"),
);

const levels = {
  60: { label: "FATAL", colorLabel: pc.bgRed("FATAL") },
  50: { label: "ERROR", colorLabel: pc.red("ERROR") },
  40: { label: "WARN ", colorLabel: pc.yellow("WARN ") },
  30: { label: "INFO ", colorLabel: pc.green("INFO ") },
  20: { label: "DEBUG", colorLabel: pc.blue("DEBUG") },
  10: { label: "TRACE", colorLabel: pc.gray("TRACE") },
} as const;

const timeFormatter = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  fractionalSecondDigits: 3,
  hour12: false,
});

const format = (log: Log, color: boolean) => {
  const time = timeFormatter.format(new Date(log.time));
  const levelObject = levels[log.level ?? 30];

  let prettyLog: string[];
  if (color) {
    const level = levelObject.colorLabel;
    const messageText = pc.reset(log.msg);

    let keyText = "";
    if (PRINT_KEYS in log) {
      for (const key of log[PRINT_KEYS] as (keyof Log)[]) {
        keyText += ` ${key}=${log[key]}`;
      }
    } else {
      for (const key of Object.keys(log)) {
        if (INTERNAL_KEYS.includes(key)) continue;
        keyText += ` ${key}=${log[key]}`;
      }
    }

    let durationText = "";
    if (log.duration) {
      durationText = ` ${pc.gray(`(${formatEta(log.duration)})`)}`;
    }

    prettyLog = [
      `${pc.dim(time)} ${level} ${messageText}${pc.dim(keyText)}${durationText}`,
    ];
  } else {
    const level = levelObject.label;

    let keyText = "";
    if (PRINT_KEYS in log) {
      keyText = (log[PRINT_KEYS] as (keyof Log)[])
        .map((key) => ` ${key}=${log[key]}`)
        .join("");
    } else {
      for (const key of Object.keys(log)) {
        if (INTERNAL_KEYS.includes(key)) continue;
        keyText += ` ${key}=${log[key]}`;
      }
    }

    let durationText = "";
    if (log.duration) {
      durationText = ` (${formatEta(log.duration)})`;
    }

    prettyLog = [`${time} ${level} ${log.msg}${keyText}${durationText}`];
  }

  if (log.error) {
    prettyLog.push(formatSerializedError(log.error, color));
  }
  return prettyLog.join("\n");
};
