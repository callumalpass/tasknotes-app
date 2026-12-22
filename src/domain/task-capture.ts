import { calendarInstantToDate } from "@tasknotes/model/calendar";
import type { NlpTriggerConfig } from "@tasknotes/model/types";
import {
  combineTaskDateTime,
  formatTaskDate,
  recurrenceLabel,
  todayString,
  type CreateTaskInput,
} from "./task";
import { captureTriggers } from "./capture-autosuggest";
import { linkDisplayLabel } from "./completion";
import {
  captureHighlightsFromSpans,
  type CaptureHighlight,
} from "./capture-highlights";

import type { TaskCollectionConfiguration } from "./task-configuration";
import type {
  NaturalLanguageParserCore,
  ParsedSpan,
  ParsedTaskData,
} from "tasknotes-nlp-core";

export interface TaskCapturePreview {
  key: string;
  label: string;
}

export interface TaskCaptureResult {
  input: CreateTaskInput;
  preview: TaskCapturePreview[];
  /** Where the parser found each value, as offsets in the parsed text. */
  highlights?: CaptureHighlight[];
}

let parserModule: Promise<typeof import("tasknotes-nlp-core")> | undefined;
const parserCache = new WeakMap<
  TaskCollectionConfiguration,
  Map<string, Promise<NaturalLanguageParserCore>>
>();

export async function parseTaskCapture(
  text: string,
  configuration: TaskCollectionConfiguration,
  locale = browserLocale(),
  knownProjects: readonly string[] = [],
): Promise<TaskCaptureResult> {
  const parser = await captureParser(configuration, locale);
  const titleWords = [
    ...dayPartsInTitle(text),
    ...choiceWordsInTitle(text, configuration),
  ].sort((left, right) => left.start - right.start);
  const projectWords = captureProjectRanges(
    text,
    knownProjects,
    captureTriggers(configuration),
  );
  const readable = (value: string) => {
    let masked = titleWords.reduce(
      (current, { start, end }) =>
        current.slice(0, start) +
        titleWordMask(end - start) +
        current.slice(end),
      value,
    );
    for (const { start, end, mask } of projectWords)
      masked = masked.slice(0, start) + mask + masked.slice(end);
    return masked;
  };
  // The portable parser has no phrase for a day of the month.
  const monthly = monthlyPhrase(text, locale);
  const source = monthly
    ? text.slice(0, monthly.start) +
      " ".repeat(monthly.end - monthly.start) +
      text.slice(monthly.end)
    : text;
  const parsed = parser.parseInputWithSpans(readable(source));
  const { data } = parsed;
  if (monthly) data.title = data.title.replace(/[ \t]+/gu, " ").trim();
  if (monthly) {
    data.recurrence = `FREQ=MONTHLY;BYMONTHDAY=${monthly.day}`;
    if (!data.scheduledDate && !data.dueDate)
      data.scheduledDate = nextMonthDay(monthly.day, configuration.timezone);
  }
  let { spans } = parsed;
  const projectNames = new Map(
    projectWords.map(({ start, end, mask }) => [mask, text.slice(start, end)]),
  );
  data.projects = data.projects?.map(
    (project) => projectNames.get(project) ?? project,
  );
  data.title = restoreTitleWords(
    closeTrailingFieldPunctuation(data.title, source, [
      ...spans,
      ...(monthly ? [monthly] : []),
    ]),
    titleWords,
    text,
  );
  // A frequency that stays in the title names the task ("weekly review");
  // only a command such as "every week" makes it repeat.
  if (spans.some((span) => span.kind === "recurrence" && span.inTitle)) {
    delete data.recurrence;
    spans = spans.filter((span) => span.kind !== "recurrence");
  }
  const highlights = captureHighlightsFromSpans(
    spans.map((span) =>
      span.kind === "project"
        ? { ...span, text: text.trimStart().slice(span.start, span.end) }
        : span,
    ),
    captureTriggers(configuration),
  );
  if (monthly)
    highlights.push({
      start: monthly.start,
      end: monthly.end,
      kind: "recurrence" as const,
    });
  highlights.sort((left, right) => left.start - right.start);
  return {
    ...mapParsedCapture(data, configuration),
    ...(highlights.length ? { highlights } : {}),
  };
}

const FIELD_PUNCTUATION = /^[.,;:!?，。；：！？、\s]*$/u;
const TRAILING_PUNCTUATION = /[.,;:!?，。；：！？、\s]*$/u;
const SEPARATORS = /[,;:，；：、\s]+/gu;
/** Wikilinks and quoted text, which the core never reads as fields. */
const LITERALS =
  /\[\[[\s\S]*?\]\]|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|(?<![\p{L}\p{N}\p{M}_])'(?:\\.|[^'\\])*'(?![\p{L}\p{N}\p{M}_])/gu;

/**
 * The core removes trailing fields but leaves the punctuation typed around them,
 * so "Call Ana #phone, @desk!" would be saved as "Call Ana, !". Commas between
 * fields separated the fields and go with them; a closing "." "!" or "?" ends
 * the title, unless the title already had its own. Punctuation inside quotes is
 * part of the text, so 'Say "Hello," #tag' keeps its comma.
 */
function closeTrailingFieldPunctuation(
  title: string,
  source: string,
  fields: readonly Pick<ParsedSpan, "start" | "end" | "inTitle">[],
): string {
  let first: number | undefined;
  let closing = "";
  for (const field of [...fields].sort((a, b) => b.start - a.start)) {
    if (field.inTitle) break;
    const after = source.slice(field.end, first).split("\n", 1)[0];
    if (!FIELD_PUNCTUATION.test(after)) break;
    closing ||= after.replace(SEPARATORS, "");
    first = field.start;
  }
  if (first === undefined) return title;

  const typed = source.slice(0, first).trimEnd();
  if (!typed) return title;
  const outside = TRAILING_PUNCTUATION.exec(typed)![0];
  // The title has its quotes removed, so remove them here to find its ending.
  const unquoted = typed
    .slice(0, typed.length - outside.length)
    .replace(LITERALS, (literal) =>
      literal.startsWith("[[") || !literal.slice(1, -1).trim()
        ? literal
        : literal.slice(1, -1),
    );
  const own = (
    TRAILING_PUNCTUATION.exec(unquoted)![0] +
    outside.replace(/[,;，；、\s]+$/u, "")
  )
    .replace(/\s+/gu, " ")
    .trimEnd();
  return (
    title.replace(TRAILING_PUNCTUATION, "") +
    own +
    (/[.!?。！？]/u.test(own) ? "" : closing)
  );
}

/** "every 1st", "every month on the 15th": a repeating day of the month. */
function monthlyPhrase(text: string, locale: string) {
  if (!locale.toLowerCase().startsWith("en")) return null;
  const match =
    /(?:^|\s)(every\s+(?:month\s+on\s+)?(?:the\s+)?(\d{1,2})(?:st|nd|rd|th))(?=[\s.,;:!?]|$)/iu.exec(
      text,
    );
  const day = Number(match?.[2]);
  if (!match || day < 1 || day > 31) return null;
  const start = match.index + match[0].length - match[1].length;
  return { day, start, end: start + match[1].length };
}

/** The next date with this day, skipping months too short to have it. */
function nextMonthDay(day: number, timezone?: string): string {
  const today = todayString(new Date(), timezone);
  const [year, month] = today.split("-").map(Number);
  for (let offset = 0; ; offset++) {
    const date = new Date(Date.UTC(year, month - 1 + offset, day));
    const value = date.toISOString().slice(0, 10);
    if (date.getUTCDate() === day && value >= today) return value;
  }
}

/** Present a project token or known phrase to the word-based NLP parser as one word. */
function captureProjectRanges(
  text: string,
  projects: readonly string[],
  triggers: readonly NlpTriggerConfig[],
) {
  const trigger = triggers.find(
    ({ propertyId }) => propertyId === "projects",
  )?.trigger;
  if (!trigger || !text.includes(trigger)) return [];
  // The portable parser interprets only the first nonblank line and treats
  // wikilinks and quoted text as literals. Keep their offsets while scanning.
  const line = /^\s*[^\n]*/u.exec(text)![0];
  const searchable = line.replace(LITERALS, (literal) =>
    " ".repeat(literal.length),
  );
  const names = projects
    .filter((name) => /\s/u.test(name))
    .sort((left, right) => right.length - left.length);
  const masks = new Map<string, string>();
  const ranges: { start: number; end: number; mask: string }[] = [];
  let marker = 0x4e00;
  let index = searchable.indexOf(trigger);
  while (index >= 0) {
    const start = index + trigger.length;
    if (index === 0 || /\s/u.test(text[index - 1])) {
      const phrase = names.find((candidate) => {
        const end = start + candidate.length;
        return (
          text.slice(start, end).toLocaleLowerCase() ===
            candidate.toLocaleLowerCase() &&
          /^[.,;:!?)]*(?:\s|$)/u.test(text.slice(end))
        );
      });
      const name =
        phrase ??
        /^\S+/u.exec(searchable.slice(start))?.[0].replace(/[.,;:!?)]+$/u, "");
      if (name && !name.startsWith("[[")) {
        // Pick a word character absent from the input to avoid aliasing real projects.
        const typed = text.slice(start, start + name.length);
        let mask = masks.get(typed);
        if (!mask) {
          while (marker <= 0x9fff && text.includes(String.fromCharCode(marker)))
            marker++;
          if (marker > 0x9fff) break;
          mask = String.fromCharCode(marker++).repeat(name.length);
          masks.set(typed, mask);
        }
        ranges.push({ start, end: start + name.length, mask });
        index = searchable.indexOf(trigger, start + name.length);
        continue;
      }
    }
    index = searchable.indexOf(trigger, start);
  }
  return ranges;
}

/** The parser drops symbols, so a stand-in has to read as a word of equal length. */
function titleWordMask(length: number): string {
  return "zqxj".repeat(length).slice(0, length);
}

const DATE_WORD_BEFORE =
  /(?:^|[\s,])(?:at|by|in the|last|next|on|this|today|tomorrow|tonight|yesterday|mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:r|rs|rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\s+$/iu;

/**
 * Finds "morning" and the like where they name the task ("Morning appointment
 * tomorrow 9am") instead of the time ("tomorrow morning"). Left in, the date
 * parser reads them as a date and ignores the one the person typed.
 */
function dayPartsInTitle(text: string): { start: number; end: number }[] {
  return [
    ...text.matchAll(
      /(?<![\p{L}\p{N}])(?:morning|afternoon|evening|night)(?![\p{L}\p{N}])/giu,
    ),
  ]
    .filter((match) => !DATE_WORD_BEFORE.test(text.slice(0, match.index)))
    .map((match) => ({
      start: match.index,
      end: match.index + match[0].length,
    }));
}

/**
 * Finds status and priority names typed as ordinary words, such as "Open the
 * shop". They set a value only with a trigger ("*open", "!high") or beside the
 * word "priority"; otherwise they would vanish from the title.
 */
function choiceWordsInTitle(
  text: string,
  configuration: TaskCollectionConfiguration,
): { start: number; end: number }[] {
  const triggers = captureTriggers(configuration);
  const triggerOf = (propertyId: string) =>
    triggers.find((entry) => entry.propertyId === propertyId)?.trigger ?? "";
  const escape = (value: string) =>
    value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const words = [
    ...configuration.statuses.flatMap(({ label, value }) =>
      [label, value].map((name) => ({ name, property: "status" })),
    ),
    ...configuration.priorities.flatMap(({ label, value }) =>
      [label, value].map((name) => ({ name, property: "priority" })),
    ),
  ];
  // "!very-high" and "!Very high" are one choice; "high" inside them is no word.
  const chosen = words
    .filter(({ name }) => name.trim())
    .flatMap(({ name, property }) =>
      [
        ...text.matchAll(
          new RegExp(
            `${escape(triggerOf(property))}${escape(name)}(?![\\p{L}\\p{N}_-])`,
            "giu",
          ),
        ),
      ].map((match) => ({
        start: match.index,
        end: match.index + match[0].length,
      })),
    );
  const found = new Map<number, number>();
  for (const { name, property } of words) {
    if (!name.trim()) continue;
    const pattern = new RegExp(
      `(?<![\\p{L}\\p{N}_${escape(triggerOf(property))}])${escape(name)}(?![\\p{L}\\p{N}_])`,
      "giu",
    );
    for (const match of text.matchAll(pattern)) {
      const end = match.index + match[0].length;
      if (chosen.some((span) => span.start < end && span.end > match.index))
        continue;
      const explicit =
        property === "priority" &&
        (/^\s*priority\b/iu.test(text.slice(end)) ||
          /\bpriority\s*:?\s*$/iu.test(text.slice(0, match.index)));
      if (!explicit)
        found.set(match.index, Math.max(found.get(match.index) ?? 0, end));
    }
  }
  return [...found].map(([start, end]) => ({ start, end }));
}

function restoreTitleWords(
  title: string,
  words: readonly { start: number; end: number }[],
  text: string,
): string {
  return words.reduce((current, { start, end }) => {
    return current.replace(titleWordMask(end - start), text.slice(start, end));
  }, title);
}

export function preloadTaskCapture(): void {
  void loadParserModule();
}

function captureParser(
  configuration: TaskCollectionConfiguration,
  locale: string,
): Promise<NaturalLanguageParserCore> {
  const language = supportedLanguage(locale);
  const key = `${language}:${locale}`;
  const cached = parserCache.get(configuration) ?? new Map();
  parserCache.set(configuration, cached);
  const existing = cached.get(key);
  if (existing) return existing;
  const created = loadParserModule().then(({ NaturalLanguageParserCore }) => {
    const triggers = {
      triggers: captureTriggers(configuration),
    };
    return new NaturalLanguageParserCore(
      configuration.statuses.map((status, order) => ({
        id: status.id,
        value: status.value,
        label: status.label,
        color: status.color,
        icon: status.icon,
        isCompleted: status.isCompleted,
        order: status.order ?? order,
        autoArchive: status.autoArchive ?? false,
        autoArchiveDelay: status.autoArchiveDelay ?? 0,
      })),
      configuration.priorities.map((priority, weight) => ({
        id: priority.id,
        value: priority.value,
        label: priority.label,
        color: priority.color,
        weight: priority.weight ?? weight,
      })),
      true,
      language,
      triggers,
      configuration.userFields.map((field) => ({
        id: field.id,
        displayName: field.displayName,
        key: field.key,
        type: field.type,
        defaultValue: field.defaultValue,
      })),
      {
        dateLocale: locale,
        referenceDate: configuration.timezone
          ? () =>
              new Date(
                calendarInstantToDate(Date.now(), configuration.timezone!),
              )
          : undefined,
      },
    );
  });
  cached.set(key, created);
  return created;
}

function loadParserModule(): Promise<typeof import("tasknotes-nlp-core")> {
  parserModule ??= import("tasknotes-nlp-core");
  return parserModule;
}

function mapParsedCapture(
  parsed: ParsedTaskData,
  configuration: TaskCollectionConfiguration,
): TaskCaptureResult {
  const scheduled = combineTaskDateTime(
    parsed.scheduledDate,
    parsed.scheduledTime,
  );
  const due = combineTaskDateTime(parsed.dueDate, parsed.dueTime);
  const customProperties = Object.fromEntries(
    Object.entries(parsed.userFields ?? {}).flatMap(([fieldId, value]) => {
      const field = configuration.userFields.find(
        (entry) => entry.id === fieldId,
      );
      return field
        ? [[field.key, normalizeUserFieldValue(value, field.type)]]
        : [];
    }),
  );
  const input: CreateTaskInput = {
    title: parsed.title.trim(),
    ...(parsed.status ? { status: parsed.status } : {}),
    ...(parsed.priority ? { priority: parsed.priority } : {}),
    ...(scheduled ? { scheduled } : {}),
    ...(due ? { due } : {}),
    ...(parsed.details ? { body: parsed.details } : {}),
    ...(parsed.tags.length ? { tags: parsed.tags } : {}),
    ...(parsed.contexts.length ? { contexts: parsed.contexts } : {}),
    ...(parsed.projects.length ? { projects: parsed.projects } : {}),
    ...(parsed.recurrence ? { recurrence: parsed.recurrence } : {}),
    ...(parsed.estimate ? { timeEstimate: parsed.estimate } : {}),
    ...(Object.keys(customProperties).length ? { customProperties } : {}),
  };
  return { input, preview: taskCapturePreview(input, configuration) };
}

export function taskCapturePreview(
  input: CreateTaskInput,
  configuration: TaskCollectionConfiguration,
): TaskCapturePreview[] {
  const preview: TaskCapturePreview[] = [];
  const timezone = configuration.timezone;
  const today = todayString(new Date(), timezone);
  if (input.scheduled)
    preview.push({
      key: "scheduled",
      label: formatTaskDate(input.scheduled, today, timezone),
    });
  if (input.due)
    preview.push({
      key: "due",
      label: `Due ${formatTaskDate(input.due, today, timezone)}`,
    });
  if (input.status) {
    const status = configuration.statuses.find(
      (entry) => entry.value === input.status,
    );
    preview.push({ key: "status", label: status?.label ?? input.status });
  }
  if (input.priority) {
    const priority = configuration.priorities.find(
      (entry) => entry.value === input.priority,
    );
    preview.push({ key: "priority", label: priority?.label ?? input.priority });
  }
  if (input.recurrence)
    preview.push({
      key: "recurrence",
      label: recurrenceLabel(input.recurrence),
    });
  if (input.timeEstimate)
    preview.push({ key: "estimate", label: formatMinutes(input.timeEstimate) });
  for (const project of input.projects ?? [])
    preview.push({
      key: `project:${project}`,
      label: `+${linkDisplayLabel(project)}`,
    });
  for (const context of input.contexts ?? [])
    preview.push({
      key: `context:${context}`,
      label: `@${linkDisplayLabel(context)}`,
    });
  for (const tag of input.tags ?? [])
    preview.push({ key: `tag:${tag}`, label: `#${tag}` });
  return preview;
}

function normalizeUserFieldValue(
  value: string | string[],
  type: TaskCollectionConfiguration["userFields"][number]["type"],
): unknown {
  if (type === "number" && typeof value === "string") {
    const number = Number(value);
    return Number.isFinite(number) ? number : value;
  }
  if (type === "boolean" && typeof value === "string")
    return value.toLocaleLowerCase() === "true";
  return value;
}

function formatMinutes(value: number): string {
  if (value < 60) return `${value} min`;
  const hours = Math.floor(value / 60);
  const minutes = value % 60;
  return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
}

function browserLocale(): string {
  return typeof navigator !== "undefined" && navigator.language
    ? navigator.language
    : "en";
}

function supportedLanguage(locale: string): string {
  const language = locale.toLocaleLowerCase().split("-")[0];
  return [
    "en",
    "es",
    "fr",
    "de",
    "ru",
    "zh",
    "ja",
    "it",
    "nl",
    "pt",
    "sv",
    "uk",
  ].includes(language)
    ? language
    : "en";
}
