import "dotenv/config";
import fontkit from "@pdf-lib/fontkit";
import { Job, Worker } from "bullmq";
import JSZip from "jszip";
import nodemailer from "nodemailer";
import {
  PDFCheckBox,
  PDFDocument,
  PDFDropdown,
  PDFName,
  PDFOptionList,
  PDFRadioGroup,
  PDFSignature,
  PDFString,
  PDFTextField,
  StandardFonts,
  degrees,
  type PDFFont,
  rgb
} from "pdf-lib";
import sharp, { type Sharp } from "sharp";
import { spawn } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, resolve, sep } from "node:path";
import { inflateRawSync, inflateSync } from "node:zlib";
import { z } from "zod";

const require = createRequire(import.meta.url);
const { PrismaClient, SignatureEnvelopeEventType, SignatureEnvelopeStatus, SignatureRequestStatus, TaskStatus } =
  require("@prisma/client") as typeof import("@prisma/client");

const EnvSchema = z.object({
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().url(),
  STORAGE_DIR: z.string().default("../../storage"),
  API_PUBLIC_URL: z.string().url().default("http://localhost:4000"),
  APP_BASE_URL: z.string().url().default("http://localhost:3000"),
  SMTP_HOST: z.string().default("localhost"),
  SMTP_PORT: z.coerce.number().default(1025),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  MAIL_FROM: z.string().default("iHatePDF <no-reply@ihatepdf.local>"),
  DEFAULT_FILE_RETENTION_HOURS: z.coerce.number().int().positive().max(24 * 365).default(72),
  WORKER_CONCURRENCY: z.coerce.number().int().positive().max(16).default(2),
  WORKER_PROCESS_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(60 * 60 * 1_000).default(300_000),
  QPDF_BIN: z.string().default("qpdf"),
  PDFTOPPM_BIN: z.string().default("pdftoppm"),
  PDFTOTEXT_BIN: z.string().default("pdftotext"),
  PDF_RENDER_DPI: z.coerce.number().int().min(72).max(300).default(144)
});

const env = EnvSchema.parse(process.env);
const EAT_TIME_ZONE = "Africa/Kampala";
const eatDateFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: EAT_TIME_ZONE,
  year: "numeric",
  month: "short",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false
});
const storageRoot = resolve(env.STORAGE_DIR);
const queueName = "pdf-tasks";
const STARTUP_RETRY_ATTEMPTS = 15;
const STARTUP_RETRY_DELAY_MS = 1500;
const WORD_MIME_TYPE =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const POWERPOINT_MIME_TYPE =
  "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const EXCEL_MIME_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const JPEG_MIME_TYPE = "image/jpeg";
const PNG_MIME_TYPE = "image/png";
const WEBP_MIME_TYPE = "image/webp";
const GIF_MIME_TYPE = "image/gif";
const EMUS_PER_POINT = 12700;
const TWIPS_PER_POINT = 20;

const prisma = new PrismaClient();
const mailTransporter = nodemailer.createTransport({
  host: env.SMTP_HOST,
  port: env.SMTP_PORT,
  secure: false,
  auth:
    env.SMTP_USER && env.SMTP_PASS
      ? {
          user: env.SMTP_USER,
          pass: env.SMTP_PASS
        }
      : undefined
});
const redisConnection = (() => {
  const url = new URL(env.REDIS_URL);
  return {
    host: url.hostname,
    port: Number(url.port || 6379),
    username: url.username || undefined,
    password: url.password || undefined,
    maxRetriesPerRequest: null as null
  };
})();

function formatEatDateTime(value: Date): string {
  return `${eatDateFormatter.format(value)} EAT`;
}

function matchesWebhookEvent(events: unknown, eventType: string): boolean {
  return Array.isArray(events) && (events.includes("*") || events.includes(eventType));
}

function signWebhookBody(secret: string, timestamp: string, body: string): string {
  return `v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

async function dispatchWebhooks(
  ownerId: string | null | undefined,
  eventType: string,
  data: Record<string, unknown>
): Promise<void> {
  if (!ownerId) {
    return;
  }

  const endpoints = await prisma.webhookEndpoint.findMany({
    where: { ownerId, active: true }
  });
  const payload = {
    id: `evt_${randomBytes(16).toString("hex")}`,
    type: eventType,
    createdAt: new Date().toISOString(),
    data
  };
  const body = JSON.stringify(payload);

  await Promise.all(
    endpoints
      .filter((endpoint) => matchesWebhookEvent(endpoint.events, eventType))
      .map(async (endpoint) => {
        const timestamp = String(Math.floor(Date.now() / 1000));
        const delivery = await prisma.webhookDelivery.create({
          data: {
            endpointId: endpoint.id,
            eventType,
            payload: payload as any,
            status: "pending"
          }
        });

        try {
          const response = await fetch(endpoint.url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "User-Agent": "iHatePDF-Webhooks/1.0",
              "X-IHatePDF-Delivery": delivery.id,
              "X-IHatePDF-Event": eventType,
              "X-IHatePDF-Timestamp": timestamp,
              "X-IHatePDF-Signature": signWebhookBody(endpoint.signingSecret, timestamp, body)
            },
            body,
            signal: AbortSignal.timeout(10_000)
          });
          const responseBody = (await response.text()).slice(0, 4096);
          await prisma.webhookDelivery.update({
            where: { id: delivery.id },
            data: {
              status: response.ok ? "delivered" : "failed",
              responseStatus: response.status,
              responseBody,
              attemptCount: 1,
              deliveredAt: response.ok ? new Date() : null
            }
          });
        } catch (error) {
          await prisma.webhookDelivery.update({
            where: { id: delivery.id },
            data: {
              status: "failed",
              errorMessage: error instanceof Error ? error.message : String(error),
              attemptCount: 1
            }
          });
        }
      })
  );
}

const MergePayloadSchema = z.object({
  taskId: z.string(),
  fileKeys: z.array(z.string()).min(2),
  outputName: z.string().min(1)
});

const JpgToPdfPayloadSchema = z.object({
  taskId: z.string(),
  fileKeys: z.array(z.string()).min(1),
  outputName: z.string().min(1)
});

const SplitPayloadSchema = z.object({
  taskId: z.string(),
  fileKey: z.string(),
  pageRanges: z.array(z.string()).min(1),
  outputPrefix: z.string().min(1)
});

const RemovePagesPayloadSchema = z.object({
  taskId: z.string(),
  fileKey: z.string(),
  pageRanges: z.array(z.string()).min(1),
  outputName: z.string().min(1)
});

const ExtractPagesPayloadSchema = z.object({
  taskId: z.string(),
  fileKey: z.string(),
  pageRanges: z.array(z.string()).min(1),
  outputName: z.string().min(1)
});

const OrganizePdfPayloadSchema = z.object({
  taskId: z.string(),
  fileKey: z.string(),
  pageOrder: z.array(z.number().int().min(1)).min(1),
  outputName: z.string().min(1)
});

const SignPayloadSchema = z.object({
  taskId: z.string(),
  fileKey: z.string(),
  signatureDataUrl: z.string().startsWith("data:image/"),
  page: z.number().int().min(1),
  x: z.number().min(0),
  y: z.number().min(0),
  width: z.number().positive(),
  height: z.number().positive(),
  outputName: z.string().min(1)
});

const SignatureRequestFieldSchema = z.object({
  fieldId: z.string(),
  type: z.enum(["signature", "initials", "name", "date", "checkbox", "text"]),
  page: z.number().int().min(1),
  x: z.number().min(0),
  y: z.number().min(0),
  width: z.number().positive(),
  height: z.number().positive(),
  label: z.string().optional(),
  valueJson: z.record(z.string(), z.unknown())
});

const SignatureRequestFinalizePayloadSchema = z.object({
  taskId: z.string(),
  envelopeId: z.string(),
  fileKey: z.string(),
  outputName: z.string().min(1),
  fields: z.array(SignatureRequestFieldSchema).min(1)
});

const CompressPayloadSchema = z.object({
  taskId: z.string(),
  fileKey: z.string(),
  outputName: z.string().min(1)
});

const ProtectPayloadSchema = z.object({
  taskId: z.string(),
  fileKey: z.string(),
  password: z.string().min(1),
  outputName: z.string().min(1)
});

const UnlockPayloadSchema = z.object({
  taskId: z.string(),
  fileKey: z.string(),
  password: z.string().min(1),
  outputName: z.string().min(1)
});

const ConvertPayloadSchema = z.object({
  taskId: z.string(),
  fileKey: z.string(),
  outputName: z.string().min(1)
});

const ImageToolOperationSchema = z.enum([
  "compress",
  "resize",
  "crop",
  "rotate",
  "convert_to_jpg",
  "convert_from_jpg",
  "watermark",
  "meme"
]);

const ImageToolOptionsSchema = z.union([
  z.object({
    operation: z.literal("compress"),
    quality: z.number().int().min(1).max(100).default(78)
  }),
  z
    .object({
      operation: z.literal("resize"),
      mode: z.enum(["pixels", "percent"]).default("pixels"),
      width: z.number().int().min(1).max(12000).optional(),
      height: z.number().int().min(1).max(12000).optional(),
      percent: z.number().int().min(1).max(500).optional()
    })
    .refine(
      (value) =>
        value.mode === "percent" ? Boolean(value.percent) : Boolean(value.width || value.height),
      {
        message: "Resize requires dimensions or a percent value."
      }
    ),
  z.object({
    operation: z.literal("crop"),
    left: z.number().int().min(0),
    top: z.number().int().min(0),
    width: z.number().int().min(1).max(12000),
    height: z.number().int().min(1).max(12000)
  }),
  z.object({
    operation: z.literal("rotate"),
    degrees: z.union([z.literal(90), z.literal(180), z.literal(270)])
  }),
  z.object({
    operation: z.literal("convert_to_jpg"),
    quality: z.number().int().min(1).max(100).default(88)
  }),
  z.object({
    operation: z.literal("convert_from_jpg"),
    format: z.enum(["png", "webp", "gif"]).default("png"),
    quality: z.number().int().min(1).max(100).default(88)
  }),
  z.object({
    operation: z.literal("watermark"),
    text: z.string().min(1).max(120),
    position: z.enum([
      "top-left",
      "top-center",
      "top-right",
      "center",
      "bottom-left",
      "bottom-center",
      "bottom-right"
    ]).default("bottom-right"),
    fontSize: z.number().int().min(12).max(240).default(42),
    color: z.string().regex(/^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/).default("#ffffff"),
    opacity: z.number().min(0.05).max(1).default(0.72)
  }),
  z.object({
    operation: z.literal("meme"),
    topText: z.string().max(120).default(""),
    bottomText: z.string().max(120).default(""),
    fontSize: z.number().int().min(18).max(240).default(54)
  })
]);

const ImageToolPayloadSchema = z.object({
  taskId: z.string(),
  fileKey: z.string(),
  operation: ImageToolOperationSchema,
  outputName: z.string().min(1),
  options: z.record(z.string(), z.unknown()).default({})
});

const EditTextSchema = z.object({
  page: z.number().int().min(1),
  x: z.number().min(0),
  y: z.number().min(0),
  width: z.number().positive().default(240),
  text: z.string().min(1),
  fontSize: z.number().min(4).max(400),
  fontFamily: z.enum(["sans", "serif", "mono", "inter", "source-serif", "roboto-mono", "cursive"]),
  align: z.enum(["left", "center", "right"]).default("left"),
  lineHeight: z.number().min(0.8).max(3).default(1.2),
  opacity: z.number().min(0).max(1).default(1),
  customFont: z
    .object({
      name: z.string().min(1),
      dataUrl: z.string().min(1)
    })
    .nullable()
    .optional(),
  bold: z.boolean(),
  italic: z.boolean(),
  underline: z.boolean(),
  color: z.string().regex(/^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/)
});

const EditRectangleSchema = z.object({
  page: z.number().int().min(1),
  x: z.number().min(0),
  y: z.number().min(0),
  width: z.number().positive(),
  height: z.number().positive(),
  color: z.string().regex(/^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/),
  opacity: z.number().min(0).max(1)
});

const EditRedactionSchema = z.object({
  page: z.number().int().min(1),
  x: z.number().min(0),
  y: z.number().min(0),
  width: z.number().positive(),
  height: z.number().positive(),
  color: z.string().regex(/^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/)
});

const EditTextReplacementSchema = z.object({
  page: z.number().int().min(1).optional(),
  find: z.string().min(1),
  replace: z.string(),
  matchCase: z.boolean(),
  color: z.string().regex(/^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/),
  fontSize: z.number().min(4).max(400).optional()
});

const EditImageSchema = z.object({
  page: z.number().int().min(1),
  x: z.number().min(0),
  y: z.number().min(0),
  width: z.number().positive(),
  height: z.number().positive(),
  dataUrl: z.string().startsWith("data:image/")
});

const EditInkSchema = z.object({
  page: z.number().int().min(1),
  color: z.string().regex(/^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/),
  thickness: z.number().min(0.5).max(24),
  points: z.array(z.object({ x: z.number().min(0), y: z.number().min(0) })).min(2).max(1000)
});

const EditFormSchema = z.object({
  name: z.string().min(1),
  type: z.enum(["text", "checkbox", "dropdown", "option-list", "radio", "signature"]),
  value: z.union([z.string(), z.boolean(), z.array(z.string())]),
  signatureDataUrl: z.string().startsWith("data:image/").optional()
});

const EditPageRotationSchema = z.object({
  page: z.number().int().min(1),
  degrees: z.union([z.literal(90), z.literal(180), z.literal(270)])
});

const EditPageNumbersSchema = z.object({
  startAt: z.number().int().min(1).max(100000),
  fontSize: z.number().min(6).max(72),
  color: z.string().regex(/^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/),
  position: z.enum([
    "top-left",
    "top-center",
    "top-right",
    "bottom-left",
    "bottom-center",
    "bottom-right"
  ]),
  margin: z.number().min(0).max(144),
  prefix: z.string().optional()
});

const EditWatermarkSchema = z.object({
  text: z.string().min(1),
  fontSize: z.number().min(18).max(240),
  color: z.string().regex(/^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/),
  opacity: z.number().min(0.05).max(0.95),
  rotation: z.number().min(-180).max(180)
});

const EditPayloadSchema = z
  .object({
    taskId: z.string(),
    fileKey: z.string(),
    textEdits: z.array(EditTextSchema).default([]),
    rectangleEdits: z.array(EditRectangleSchema).default([]),
    redactionEdits: z.array(EditRedactionSchema).default([]),
    textReplacementEdits: z.array(EditTextReplacementSchema).default([]),
    imageEdits: z.array(EditImageSchema).default([]),
    inkEdits: z.array(EditInkSchema).default([]),
    formEdits: z.array(EditFormSchema).default([]),
    pageRotations: z.array(EditPageRotationSchema).default([]),
    pageNumbers: EditPageNumbersSchema.optional(),
    watermark: EditWatermarkSchema.optional(),
    outputMode: z.enum(["flattened", "editable-annotations"]).default("flattened"),
    outputName: z.string().min(1),
    expiresAtIso: z.string().datetime().optional()
  })
  .refine(
    (value) =>
      value.textEdits.length +
        value.rectangleEdits.length +
        value.redactionEdits.length +
        value.textReplacementEdits.length +
        value.imageEdits.length +
        value.inkEdits.length +
        value.formEdits.length +
        value.pageRotations.length +
        (value.pageNumbers ? 1 : 0) +
        (value.watermark ? 1 : 0) >
      0,
    {
      message: "At least one edit operation is required."
    }
  );

type MergePayload = z.infer<typeof MergePayloadSchema>;
type JpgToPdfPayload = z.infer<typeof JpgToPdfPayloadSchema>;
type SplitPayload = z.infer<typeof SplitPayloadSchema>;
type RemovePagesPayload = z.infer<typeof RemovePagesPayloadSchema>;
type ExtractPagesPayload = z.infer<typeof ExtractPagesPayloadSchema>;
type OrganizePdfPayload = z.infer<typeof OrganizePdfPayloadSchema>;
type SignPayload = z.infer<typeof SignPayloadSchema>;
type SignatureRequestFinalizePayload = z.infer<typeof SignatureRequestFinalizePayloadSchema>;
type CompressPayload = z.infer<typeof CompressPayloadSchema>;
type ProtectPayload = z.infer<typeof ProtectPayloadSchema>;
type UnlockPayload = z.infer<typeof UnlockPayloadSchema>;
type ConvertPayload = z.infer<typeof ConvertPayloadSchema>;
type ImageToolPayload = z.infer<typeof ImageToolPayloadSchema>;
type EditPayload = z.infer<typeof EditPayloadSchema>;
type ProgressReporter = (percent: number, message: string) => Promise<void>;

function clampProgress(percent: number): number {
  return Math.max(0, Math.min(100, Math.round(percent)));
}
type RenderedPdfPage = {
  pageNumber: number;
  widthPt: number;
  heightPt: number;
  imageBuffer: Buffer;
  imageFileName: string;
};

type RenderedJpegPage = {
  pageNumber: number;
  imageBuffer: Buffer;
  imageFileName: string;
};

type TextReplacementMatch = {
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  replacement: EditPayload["textReplacementEdits"][number];
};

function sanitizeFileName(name: string): string {
  const base = name.replace(/[^a-zA-Z0-9_.-]/g, "_").trim();
  return base || `file-${randomUUID()}`;
}

function safeNameWithExtension(name: string, extension: string): string {
  const safe = sanitizeFileName(name);
  return safe.toLowerCase().endsWith(extension.toLowerCase()) ? safe : `${safe}${extension}`;
}

function safePdfName(name: string): string {
  return safeNameWithExtension(name, ".pdf");
}

function safeJpgName(name: string): string {
  return safeNameWithExtension(name, ".jpg");
}

function safeImageName(name: string, extension: string): string {
  return safeNameWithExtension(name, extension);
}

function safeZipName(name: string): string {
  return safeNameWithExtension(name, ".zip");
}

function stripFileExtension(name: string): string {
  const lastDot = name.lastIndexOf(".");
  return lastDot > 0 ? name.slice(0, lastDot) : name;
}

function isJpegDataUrl(dataUrl: string): boolean {
  return dataUrl.startsWith("data:image/jpeg") || dataUrl.startsWith("data:image/jpg");
}

function parseDataUrl(dataUrl: string): Buffer {
  const splitIndex = dataUrl.indexOf(",");
  if (splitIndex === -1) {
    throw new Error("Invalid signature data URL.");
  }

  const base64 = dataUrl.slice(splitIndex + 1);
  return Buffer.from(base64, "base64");
}

function resolveStoragePath(objectKey: string): string {
  const absolutePath = resolve(storageRoot, objectKey);

  if (absolutePath !== storageRoot && !absolutePath.startsWith(`${storageRoot}${sep}`)) {
    throw new Error("Invalid object key path traversal attempt.");
  }

  return absolutePath;
}

async function ensureStorageDir(): Promise<void> {
  await mkdir(storageRoot, { recursive: true });
}

async function downloadObject(objectKey: string): Promise<Buffer> {
  return readFile(resolveStoragePath(objectKey));
}

function sha256(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function wrapCertificateText(text: string, maxLength = 108): string[] {
  if (text.length <= maxLength) {
    return [text];
  }

  const words = text.split(/\s+/);
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= maxLength) {
      current = candidate;
    } else {
      if (current) {
        lines.push(current);
      }
      current = word;
    }
  }
  if (current) {
    lines.push(current);
  }
  return lines;
}

async function buildAuditCertificate(envelope: any, finalBuffer: Buffer): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const lines: string[] = [
    "iHatePDF Audit Certificate",
    `Envelope ID: ${envelope.id}`,
    `Document: ${envelope.sourceFile.fileName}`,
    `Final output: ${envelope.outputName}`,
    `Requester: ${envelope.requesterEmail}`,
    `Status: ${envelope.status}`,
    `Created: ${formatEatDateTime(envelope.createdAt)}`,
    `Completed: ${envelope.completedAt ? formatEatDateTime(envelope.completedAt) : "Not completed"}`,
    `Final file ID: ${envelope.finalFileId ?? "Not available"}`,
    `Final PDF SHA-256: ${sha256(finalBuffer)}`,
    "",
    "Recipients"
  ];

  for (const recipient of envelope.recipients) {
    lines.push(
      `- ${recipient.name ?? recipient.email} <${recipient.email}> | ${recipient.role ?? "Signer"} | ${recipient.status} | OTP verified: ${recipient.otpVerifiedAt ? formatEatDateTime(recipient.otpVerifiedAt) : "no"} | passcode: ${recipient.passcodeHash ? (recipient.passcodeVerifiedAt ? "verified" : "required") : "not required"}`
    );
  }

  lines.push("", "Event Log");
  for (const event of envelope.events) {
    const evidence = [event.actorEmail, event.ipAddress, event.userAgent].filter(Boolean).join(" | ");
    lines.push(`- ${formatEatDateTime(event.createdAt)} | ${event.type} | ${event.description}${evidence ? ` | ${evidence}` : ""}`);
  }

  let page = pdf.addPage();
  let y = page.getHeight() - 48;
  for (const [index, rawLine] of lines.entries()) {
    const isTitle = index === 0;
    const font = isTitle ? bold : regular;
    const size = isTitle ? 16 : 9;
    for (const line of wrapCertificateText(rawLine)) {
      if (y < 48) {
        page = pdf.addPage();
        y = page.getHeight() - 48;
      }
      page.drawText(line, {
        x: 48,
        y,
        size,
        font,
        color: isTitle ? rgb(0.08, 0.18, 0.3) : rgb(0.12, 0.12, 0.12)
      });
      y -= isTitle ? 22 : 14;
    }
  }

  return Buffer.from(await pdf.save());
}

async function runCommand(command: string, args: string[]): Promise<void> {
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, env.WORKER_PROCESS_TIMEOUT_MS);
    timeout.unref();

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    child.on("error", (error) => {
      clearTimeout(timeout);
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        const installHint =
          command === env.QPDF_BIN
            ? 'Install qpdf (for macOS: brew install qpdf).'
            : command === env.PDFTOPPM_BIN || command === env.PDFTOTEXT_BIN
              ? 'Install poppler-utils or poppler so "pdftoppm" and "pdftotext" are available.'
              : `Install the required tool "${command}".`;
        rejectPromise(new Error(`Required tool "${command}" is not installed. ${installHint}`));
        return;
      }

      rejectPromise(error);
    });

    child.on("close", (code) => {
      clearTimeout(timeout);
      if (timedOut) {
        rejectPromise(
          new Error(`${command} exceeded the ${env.WORKER_PROCESS_TIMEOUT_MS}ms worker process limit.`)
        );
        return;
      }
      if (code === 0) {
        resolvePromise();
        return;
      }

      rejectPromise(new Error(stderr.trim() || `${command} exited with code ${code}`));
    });
  });
}

async function withTempDir<T>(task: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(resolve(tmpdir(), "ihatepdf-"));
  try {
    return await task(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolveFn) => setTimeout(resolveFn, ms));
}

async function retry<T>(
  label: string,
  operation: () => Promise<T>,
  attempts: number,
  delayMs: number
): Promise<T> {
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      console.error(`[startup:${label}] attempt ${attempt}/${attempts} failed: ${errorMessage(error)}`);
      if (attempt < attempts) {
        await sleep(delayMs);
      }
    }
  }

  throw lastError;
}

async function uploadObject(
  objectKey: string,
  contentType: string,
  body: Buffer,
  fileName: string,
  expiresAt = new Date(Date.now() + env.DEFAULT_FILE_RETENTION_HOURS * 60 * 60 * 1000)
): Promise<string> {
  const path = resolveStoragePath(objectKey);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, body);

  const file = await prisma.fileObject.create({
    data: {
      objectKey,
      fileName,
      mimeType: contentType,
      sizeBytes: BigInt(body.byteLength),
      expiresAt
    }
  });

  return file.id;
}

function createOutputObjectKey(fileName: string): string {
  return `outputs/${new Date().toISOString().slice(0, 10)}/${randomUUID()}-${fileName}`;
}

async function saveOutputFile(fileName: string, contentType: string, body: Buffer): Promise<string> {
  return uploadObject(createOutputObjectKey(fileName), contentType, body, fileName);
}

async function updateTaskProgress(
  taskId: string,
  progressPercent: number,
  progressMessage: string
): Promise<void> {
  await prisma.task.update({
    where: { id: taskId },
    data: {
      progressPercent: clampProgress(progressPercent),
      progressMessage
    }
  });
}

async function markProcessing(taskId: string, progressMessage = "Preparing task..."): Promise<void> {
  await prisma.task.update({
    where: { id: taskId },
    data: {
      status: TaskStatus.processing,
      progressPercent: 5,
      progressMessage
    }
  });
}

async function markFailed(taskId: string, error: unknown): Promise<void> {
  const message = error instanceof Error ? error.message : "Unknown task error";
  const task = await prisma.task.update({
    where: { id: taskId },
    data: {
      status: TaskStatus.failed,
      errorMessage: message,
      progressMessage: message
    }
  });

  await prisma.signatureRequest.updateMany({
    where: {
      signedTaskId: taskId,
      status: SignatureRequestStatus.pending
    },
    data: {
      status: SignatureRequestStatus.cancelled
    }
  });

  const envelopes = await prisma.signatureEnvelope.findMany({
    where: {
      finalTaskId: taskId,
      status: SignatureEnvelopeStatus.finalizing
    },
    select: {
      id: true,
      ownerId: true
    }
  });

  if (envelopes.length > 0) {
    await prisma.signatureEnvelope.updateMany({
      where: {
        finalTaskId: taskId,
        status: SignatureEnvelopeStatus.finalizing
      },
      data: {
        status: SignatureEnvelopeStatus.finalization_failed
      }
    });

    await prisma.signatureEnvelopeEvent.createMany({
      data: envelopes.map((envelope) => ({
        envelopeId: envelope.id,
        type: SignatureEnvelopeEventType.finalization_failed,
        description: "Final signed PDF rendering failed.",
        metadata: {
          taskId,
          error: message
        }
      }))
    });

    await Promise.all(
      envelopes.map((envelope) =>
        dispatchWebhooks(envelope.ownerId, "signing.envelope.finalization_failed", {
          envelopeId: envelope.id,
          taskId,
          error: message
        })
      )
    );
  }

  await dispatchWebhooks(task.ownerId, "task.failed", {
    taskId,
    type: task.type,
    status: TaskStatus.failed,
    error: message
  });
}

async function sendCompletionEmailsForTask(taskId: string, outputFileId: string): Promise<void> {
  const envelopes = await prisma.signatureEnvelope.findMany({
    where: {
      finalTaskId: taskId,
      finalFileId: outputFileId
    },
    include: {
      sourceFile: true,
      finalFile: true,
      recipients: {
        orderBy: [{ routingOrder: "asc" }, { createdAt: "asc" }]
      },
      fields: {
        include: {
          recipient: true,
          value: true
        },
        orderBy: [{ page: "asc" }, { createdAt: "asc" }]
      },
      events: {
        orderBy: { createdAt: "asc" }
      }
    }
  });

  for (const envelope of envelopes) {
    if (!envelope.finalFile) {
      continue;
    }

    const finalBuffer = await downloadObject(envelope.finalFile.objectKey);
    const certificateBuffer = await buildAuditCertificate(envelope, finalBuffer);
    const canAttachFinal = finalBuffer.byteLength <= 9 * 1024 * 1024;
    const recipients = [
      {
        email: envelope.requesterEmail,
        name: "Requester",
        link: `${env.APP_BASE_URL}/sign-pdf?envelope=${encodeURIComponent(envelope.id)}`
      },
      ...envelope.recipients.map((recipient) => ({
        email: recipient.email,
        name: recipient.name ?? recipient.email,
        link: `${env.API_PUBLIC_URL}/api/files/signature-requests/${encodeURIComponent(recipient.token)}/final-download`
      }))
    ];
    const uniqueRecipients = new Map(recipients.map((recipient) => [recipient.email, recipient]));

    for (const recipient of uniqueRecipients.values()) {
      try {
        await mailTransporter.sendMail({
          from: env.MAIL_FROM,
          to: recipient.email,
          subject: envelope.title ? `Completed signature packet: ${envelope.title}` : "Completed signed PDF",
          text: [
            "Hello,",
            "",
            `The signing workflow${envelope.title ? ` for "${envelope.title}"` : ""} is complete.`,
            canAttachFinal
              ? "The final signed PDF is attached."
              : "Use the secure link below to download the final signed PDF:",
            canAttachFinal ? null : recipient.link,
            "The audit certificate is attached.",
            `Envelope ID: ${envelope.id}`,
            "",
            "Regards,",
            "RENU 360"
          ].join("\n"),
          attachments: [
            ...(canAttachFinal
              ? [
                  {
                    filename: envelope.finalFile.fileName,
                    content: finalBuffer,
                    contentType: "application/pdf"
                  }
                ]
              : []),
            {
              filename: `${envelope.id}-audit-certificate.pdf`,
              content: certificateBuffer,
              contentType: "application/pdf"
            }
          ]
        });

        await prisma.signatureEnvelopeEvent.create({
          data: {
            envelopeId: envelope.id,
            type: SignatureEnvelopeEventType.completion_email_sent,
            actorEmail: recipient.email,
            description: `Completion email sent to ${recipient.email}.`,
            metadata: {
              taskId,
              attachedFinalPdf: canAttachFinal
            }
          }
        });
      } catch (error) {
        await prisma.signatureEnvelopeEvent.create({
          data: {
            envelopeId: envelope.id,
            type: SignatureEnvelopeEventType.completion_email_failed,
            actorEmail: recipient.email,
            description: `Completion email failed for ${recipient.email}.`,
            metadata: {
              taskId,
              error: error instanceof Error ? error.message : String(error)
            }
          }
        });
      }
    }
  }
}

async function markCompleted(taskId: string, outputFileId: string): Promise<void> {
  const finalizingEnvelopes = await prisma.signatureEnvelope.findMany({
    where: {
      finalTaskId: taskId,
      status: "finalizing"
    },
    select: {
      id: true,
      ownerId: true
    }
  });

  const task = await prisma.task.update({
    where: { id: taskId },
    data: {
      status: TaskStatus.completed,
      outputFileId,
      errorMessage: null,
      progressPercent: 100,
      progressMessage: "Completed"
    }
  });

  if (task.ownerId) {
    await prisma.fileObject.update({
      where: { id: outputFileId },
      data: { ownerId: task.ownerId }
    });
  }

  await prisma.signatureRequest.updateMany({
    where: {
      signedTaskId: taskId,
      status: SignatureRequestStatus.pending
    },
    data: {
      status: SignatureRequestStatus.completed,
      signedAt: new Date()
    }
  });

  await prisma.signatureEnvelope.updateMany({
    where: {
      finalTaskId: taskId,
      status: "finalizing"
    },
    data: {
      status: "completed",
      completedAt: new Date(),
      finalFileId: outputFileId
    }
  });

  await sendCompletionEmailsForTask(taskId, outputFileId);

  await dispatchWebhooks(task.ownerId, "task.completed", {
    taskId,
    type: task.type,
    status: TaskStatus.completed,
    outputFileId
  });

  await Promise.all(
    finalizingEnvelopes.map((envelope) =>
      dispatchWebhooks(envelope.ownerId, "signing.envelope.completed", {
        envelopeId: envelope.id,
        taskId,
        outputFileId
      })
    )
  );
}

async function runMerge(payload: MergePayload, reportProgress: ProgressReporter): Promise<string> {
  const merged = await PDFDocument.create();

  for (const [index, key] of payload.fileKeys.entries()) {
    await reportProgress(
      12 + Math.floor((index / payload.fileKeys.length) * 58),
      `Merging file ${index + 1} of ${payload.fileKeys.length}...`
    );
    const sourceBuffer = await downloadObject(key);
    const source = await PDFDocument.load(sourceBuffer);
    const copiedPages = await merged.copyPages(source, source.getPageIndices());
    copiedPages.forEach((page) => merged.addPage(page));
  }

  await reportProgress(82, "Building merged PDF...");
  const outputBuffer = Buffer.from(await merged.save());
  const fileName = safePdfName(payload.outputName);
  const objectKey = `outputs/${new Date().toISOString().slice(0, 10)}/${randomUUID()}-${fileName}`;

  await reportProgress(96, "Saving merged file...");
  return uploadObject(objectKey, "application/pdf", outputBuffer, fileName);
}

function validatePageRanges(ranges: string[]): void {
  for (const range of ranges) {
    if (!/^\d+(-\d+)?$/.test(range)) {
      throw new Error(`Invalid page range: ${range}. Use values like 1 or 2-4.`);
    }
  }
}

function parseRange(range: string, totalPages: number): number[] {
  const [startRaw, endRaw] = range.split("-");
  const start = Number(startRaw);
  const end = endRaw ? Number(endRaw) : start;

  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 1 ||
    end < 1 ||
    start > end ||
    end > totalPages
  ) {
    throw new Error(`Invalid page range: ${range}. PDF has ${totalPages} page(s).`);
  }

  const pageIndices: number[] = [];
  for (let page = start; page <= end; page += 1) {
    pageIndices.push(page - 1);
  }

  return pageIndices;
}

function expandPageRanges(ranges: string[], totalPages: number): number[] {
  return ranges.flatMap((range) => parseRange(range, totalPages));
}

function uniquePageIndices(pageIndices: number[]): number[] {
  return Array.from(new Set(pageIndices));
}

function parsePageOrder(pageOrder: number[], totalPages: number): number[] {
  return pageOrder.map((pageNumber) => {
    if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > totalPages) {
      throw new Error(`Invalid page number ${pageNumber}. PDF has ${totalPages} page(s).`);
    }

    return pageNumber - 1;
  });
}

async function createPdfFromPageIndices(source: PDFDocument, pageIndices: number[]): Promise<Buffer> {
  const nextPdf = await PDFDocument.create();
  const copiedPages = await nextPdf.copyPages(source, pageIndices);
  copiedPages.forEach((page) => nextPdf.addPage(page));
  return Buffer.from(await nextPdf.save());
}

async function runSplit(payload: SplitPayload, reportProgress: ProgressReporter): Promise<string> {
  validatePageRanges(payload.pageRanges);

  await reportProgress(12, "Loading source PDF...");
  const sourceBuffer = await downloadObject(payload.fileKey);
  const source = await PDFDocument.load(sourceBuffer);
  const totalPages = source.getPageCount();
  const chunks = payload.pageRanges.map((range) => ({ range, pages: parseRange(range, totalPages) }));

  if (chunks.length === 1) {
    const only = chunks[0];
    await reportProgress(45, `Extracting pages ${only.range}...`);
    const splitDoc = await PDFDocument.create();
    const copiedPages = await splitDoc.copyPages(source, only.pages);
    copiedPages.forEach((page) => splitDoc.addPage(page));

    await reportProgress(86, "Saving split PDF...");
    const body = Buffer.from(await splitDoc.save());
    const fileName = safePdfName(`${payload.outputPrefix}-${only.range}.pdf`);
    const objectKey = `outputs/${new Date().toISOString().slice(0, 10)}/${randomUUID()}-${fileName}`;
    return uploadObject(objectKey, "application/pdf", body, fileName);
  }

  const zip = new JSZip();
  for (const [index, chunk] of chunks.entries()) {
    await reportProgress(
      25 + Math.floor((index / chunks.length) * 50),
      `Creating split ${index + 1} of ${chunks.length}...`
    );
    const splitDoc = await PDFDocument.create();
    const copiedPages = await splitDoc.copyPages(source, chunk.pages);
    copiedPages.forEach((page) => splitDoc.addPage(page));
    const splitBytes = Buffer.from(await splitDoc.save());
    const fileName = safePdfName(`${payload.outputPrefix}-${chunk.range}.pdf`);
    zip.file(fileName, splitBytes);
  }

  await reportProgress(84, "Packaging split files...");
  const zipData = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  const zipName = `${payload.outputPrefix}-split.zip`;
  const objectKey = `outputs/${new Date().toISOString().slice(0, 10)}/${randomUUID()}-${zipName}`;

  await reportProgress(96, "Saving split archive...");
  return uploadObject(objectKey, "application/zip", zipData, zipName);
}

async function runRemovePages(
  payload: RemovePagesPayload,
  reportProgress: ProgressReporter
): Promise<string> {
  validatePageRanges(payload.pageRanges);

  await reportProgress(12, "Loading source PDF...");
  const sourceBuffer = await downloadObject(payload.fileKey);
  const source = await PDFDocument.load(sourceBuffer);
  const totalPages = source.getPageCount();
  const removedPages = new Set(expandPageRanges(payload.pageRanges, totalPages));
  const keptPages = Array.from({ length: totalPages }, (_, index) => index).filter(
    (pageIndex) => !removedPages.has(pageIndex)
  );

  if (keptPages.length === 0) {
    throw new Error("Cannot remove every page from the PDF.");
  }

  await reportProgress(48, `Rebuilding PDF with ${keptPages.length} remaining page(s)...`);
  const body = await createPdfFromPageIndices(source, keptPages);
  const fileName = safePdfName(payload.outputName);
  const objectKey = `outputs/${new Date().toISOString().slice(0, 10)}/${randomUUID()}-${fileName}`;

  await reportProgress(96, "Saving updated PDF...");
  return uploadObject(objectKey, "application/pdf", body, fileName);
}

async function runExtractPages(
  payload: ExtractPagesPayload,
  reportProgress: ProgressReporter
): Promise<string> {
  validatePageRanges(payload.pageRanges);

  await reportProgress(12, "Loading source PDF...");
  const sourceBuffer = await downloadObject(payload.fileKey);
  const source = await PDFDocument.load(sourceBuffer);
  const totalPages = source.getPageCount();
  const extractedPages = uniquePageIndices(expandPageRanges(payload.pageRanges, totalPages));

  await reportProgress(48, `Extracting ${extractedPages.length} page(s)...`);
  const body = await createPdfFromPageIndices(source, extractedPages);
  const fileName = safePdfName(payload.outputName);
  const objectKey = `outputs/${new Date().toISOString().slice(0, 10)}/${randomUUID()}-${fileName}`;

  await reportProgress(96, "Saving extracted PDF...");
  return uploadObject(objectKey, "application/pdf", body, fileName);
}

async function runOrganizePdf(
  payload: OrganizePdfPayload,
  reportProgress: ProgressReporter
): Promise<string> {
  await reportProgress(12, "Loading source PDF...");
  const sourceBuffer = await downloadObject(payload.fileKey);
  const source = await PDFDocument.load(sourceBuffer);
  const totalPages = source.getPageCount();
  const orderedPages = parsePageOrder(payload.pageOrder, totalPages);

  await reportProgress(48, `Reordering ${orderedPages.length} page slot(s)...`);
  const body = await createPdfFromPageIndices(source, orderedPages);
  const fileName = safePdfName(payload.outputName);
  const objectKey = `outputs/${new Date().toISOString().slice(0, 10)}/${randomUUID()}-${fileName}`;

  await reportProgress(96, "Saving organized PDF...");
  return uploadObject(objectKey, "application/pdf", body, fileName);
}

async function runSign(payload: SignPayload, reportProgress: ProgressReporter): Promise<string> {
  await reportProgress(12, "Loading source PDF...");
  const inputBuffer = await downloadObject(payload.fileKey);
  const pdfDoc = await PDFDocument.load(inputBuffer);

  const pages = pdfDoc.getPages();
  if (payload.page > pages.length) {
    throw new Error(`Invalid page number ${payload.page}. PDF has ${pages.length} page(s).`);
  }

  const signatureImage = parseDataUrl(payload.signatureDataUrl);
  const embeddedImage = isJpegDataUrl(payload.signatureDataUrl)
    ? await pdfDoc.embedJpg(signatureImage)
    : await pdfDoc.embedPng(signatureImage);

  const page = pages[payload.page - 1];
  await reportProgress(58, `Placing signature on page ${payload.page}...`);
  page.drawImage(embeddedImage, {
    x: payload.x,
    y: payload.y,
    width: payload.width,
    height: payload.height
  });

  await reportProgress(86, "Saving signed PDF...");
  const signed = await pdfDoc.save();
  const fileName = safePdfName(payload.outputName);
  const objectKey = `outputs/${new Date().toISOString().slice(0, 10)}/${randomUUID()}-${fileName}`;

  await reportProgress(96, "Saving signed file...");
  return uploadObject(objectKey, "application/pdf", Buffer.from(signed), fileName);
}

async function runSignatureRequestFinalize(
  payload: SignatureRequestFinalizePayload,
  reportProgress: ProgressReporter
): Promise<string> {
  await reportProgress(12, "Loading source PDF...");
  const inputBuffer = await downloadObject(payload.fileKey);
  const pdfDoc = await PDFDocument.load(inputBuffer, { ignoreEncryption: true });
  const pages = pdfDoc.getPages();
  const embeddedFonts = new Map<StandardFonts, Awaited<ReturnType<typeof pdfDoc.embedFont>>>();

  const getEmbeddedFont = async (fontName: StandardFonts) => {
    let font = embeddedFonts.get(fontName);
    if (!font) {
      font = await pdfDoc.embedFont(fontName);
      embeddedFonts.set(fontName, font);
    }
    return font;
  };

  const font = await getEmbeddedFont(StandardFonts.Helvetica);
  const boldFont = await getEmbeddedFont(StandardFonts.HelveticaBold);

  for (const [index, field] of payload.fields.entries()) {
    if (field.page > pages.length) {
      throw new Error(`Invalid page number ${field.page}. PDF has ${pages.length} page(s).`);
    }

    const page = pages[field.page - 1];
    if (field.type === "signature") {
      const signatureDataUrl = field.valueJson.signatureDataUrl;
      if (typeof signatureDataUrl !== "string" || !signatureDataUrl.startsWith("data:image/")) {
        throw new Error(`Signature field ${field.fieldId} is missing image data.`);
      }

      const imageData = parseDataUrl(signatureDataUrl);
      const embeddedImage = isJpegDataUrl(signatureDataUrl)
        ? await pdfDoc.embedJpg(imageData)
        : await pdfDoc.embedPng(imageData);

      page.drawImage(embeddedImage, {
        x: field.x,
        y: field.y,
        width: field.width,
        height: field.height
      });
    } else if (field.type === "checkbox") {
      const checked = Boolean(field.valueJson.checked);
      if (checked) {
        const size = Math.max(10, Math.min(field.width, field.height) * 0.72);
        page.drawText("X", {
          x: field.x + Math.max(2, (field.width - size * 0.55) / 2),
          y: field.y + Math.max(1, (field.height - size) / 2),
          size,
          font: boldFont,
          color: rgb(0.09, 0.2, 0.33)
        });
      }
    } else {
      const textValue = field.valueJson.text;
      if (typeof textValue !== "string" || !textValue.trim()) {
        throw new Error(`Field ${field.fieldId} is missing text content.`);
      }

      const fontSize = Math.max(9, Math.min(18, field.height * 0.58));
      page.drawText(textValue.trim(), {
        x: field.x + 4,
        y: field.y + Math.max(2, (field.height - fontSize) / 2),
        size: fontSize,
        font,
        color: rgb(0.09, 0.2, 0.33),
        maxWidth: Math.max(24, field.width - 8)
      });
    }

    await reportProgress(
      22 + Math.floor(((index + 1) / payload.fields.length) * 60),
      `Rendering signed field ${index + 1} of ${payload.fields.length}...`
    );
  }

  await reportProgress(88, "Saving final signed PDF...");
  const finalizedBuffer = Buffer.from(await pdfDoc.save());
  const fileName = safePdfName(payload.outputName);
  await reportProgress(96, "Saving signed output...");
  return uploadObject(createOutputObjectKey(fileName), "application/pdf", finalizedBuffer, fileName);
}

async function runCompress(payload: CompressPayload, reportProgress: ProgressReporter): Promise<string> {
  const inputPath = resolveStoragePath(payload.fileKey);

  await reportProgress(18, "Preparing PDF for compression...");
  const outputBuffer = await withTempDir(async (dir) => {
    const outputPath = resolve(dir, `compressed-${randomUUID()}.pdf`);
    const inputBuffer = await readFile(inputPath);

    await reportProgress(52, "Recompressing PDF streams...");
    await runCommand(env.QPDF_BIN, [
      "--compress-streams=y",
      "--decode-level=generalized",
      "--recompress-flate",
      "--compression-level=9",
      "--object-streams=generate",
      inputPath,
      outputPath
    ]);

    await reportProgress(82, "Finalizing compressed PDF...");
    const optimizedBuffer = await readFile(outputPath);
    return optimizedBuffer.byteLength <= inputBuffer.byteLength ? optimizedBuffer : inputBuffer;
  });

  const fileName = safePdfName(payload.outputName);
  const objectKey = `outputs/${new Date().toISOString().slice(0, 10)}/${randomUUID()}-${fileName}`;
  await reportProgress(96, "Saving compressed PDF...");
  return uploadObject(objectKey, "application/pdf", outputBuffer, fileName);
}

async function runJpgToPdf(
  payload: JpgToPdfPayload,
  reportProgress: ProgressReporter
): Promise<string> {
  const pdfDoc = await PDFDocument.create();

  for (const [index, key] of payload.fileKeys.entries()) {
    await reportProgress(
      14 + Math.floor((index / payload.fileKeys.length) * 60),
      `Embedding image ${index + 1} of ${payload.fileKeys.length}...`
    );
    const imageBuffer = await downloadObject(key);
    const jpgImage = await pdfDoc.embedJpg(imageBuffer);
    const page = pdfDoc.addPage([jpgImage.width, jpgImage.height]);
    page.drawImage(jpgImage, {
      x: 0,
      y: 0,
      width: jpgImage.width,
      height: jpgImage.height
    });
  }

  await reportProgress(82, "Building PDF from JPG pages...");
  const outputBuffer = Buffer.from(await pdfDoc.save());
  const fileName = safePdfName(payload.outputName);
  await reportProgress(96, "Saving PDF...");
  return saveOutputFile(fileName, "application/pdf", outputBuffer);
}

async function runProtect(payload: ProtectPayload, reportProgress: ProgressReporter): Promise<string> {
  const inputPath = resolveStoragePath(payload.fileKey);

  await reportProgress(18, "Preparing encrypted output...");
  const outputBuffer = await withTempDir(async (dir) => {
    const outputPath = resolve(dir, `protected-${randomUUID()}.pdf`);
    await reportProgress(52, "Encrypting PDF...");
    await runCommand(env.QPDF_BIN, [
      "--encrypt",
      payload.password,
      payload.password,
      "256",
      "--",
      inputPath,
      outputPath
    ]);

    return readFile(outputPath);
  });

  const fileName = safePdfName(payload.outputName);
  const objectKey = `outputs/${new Date().toISOString().slice(0, 10)}/${randomUUID()}-${fileName}`;
  await reportProgress(96, "Saving protected PDF...");
  return uploadObject(objectKey, "application/pdf", outputBuffer, fileName);
}

async function runUnlock(payload: UnlockPayload, reportProgress: ProgressReporter): Promise<string> {
  const inputPath = resolveStoragePath(payload.fileKey);

  await reportProgress(18, "Preparing decrypted output...");
  const outputBuffer = await withTempDir(async (dir) => {
    const outputPath = resolve(dir, `unlocked-${randomUUID()}.pdf`);
    await reportProgress(52, "Removing PDF password...");
    await runCommand(env.QPDF_BIN, [
      `--password=${payload.password}`,
      "--decrypt",
      inputPath,
      outputPath
    ]);

    return readFile(outputPath);
  });

  const fileName = safePdfName(payload.outputName);
  const objectKey = `outputs/${new Date().toISOString().slice(0, 10)}/${randomUUID()}-${fileName}`;
  await reportProgress(96, "Saving unlocked PDF...");
  return uploadObject(objectKey, "application/pdf", outputBuffer, fileName);
}

function trimTrailingLineBreaks(buffer: Buffer): Buffer {
  let end = buffer.length;
  while (end > 0 && (buffer[end - 1] === 0x0a || buffer[end - 1] === 0x0d)) {
    end -= 1;
  }
  return buffer.subarray(0, end);
}

function decodeUtf16Be(value: Buffer): string {
  const evenLength = value.length - (value.length % 2);
  const swapped = Buffer.allocUnsafe(evenLength);
  for (let index = 0; index < evenLength; index += 2) {
    swapped[index] = value[index + 1];
    swapped[index + 1] = value[index];
  }
  return swapped.toString("utf16le");
}

function decodePdfHexString(token: string): string {
  const hexBody = token.slice(1, -1).replace(/\s+/g, "");
  if (!hexBody) {
    return "";
  }

  const paddedHex = hexBody.length % 2 === 0 ? hexBody : `${hexBody}0`;
  const value = Buffer.from(paddedHex, "hex");
  if (value.length >= 2 && value[0] === 0xfe && value[1] === 0xff) {
    return decodeUtf16Be(value.subarray(2));
  }

  if (value.length >= 2 && value[0] === 0xff && value[1] === 0xfe) {
    return value.subarray(2).toString("utf16le");
  }

  return value.toString("latin1");
}

function decodePdfLiteralString(token: string): string {
  let output = "";
  for (let index = 1; index < token.length - 1; index += 1) {
    const char = token[index];
    if (char !== "\\") {
      output += char;
      continue;
    }

    const next = token[index + 1];
    if (!next) {
      break;
    }

    if (/[0-7]/.test(next)) {
      let octal = next;
      let cursor = index + 2;
      while (cursor < token.length - 1 && octal.length < 3 && /[0-7]/.test(token[cursor])) {
        octal += token[cursor];
        cursor += 1;
      }
      output += String.fromCharCode(parseInt(octal, 8));
      index = cursor - 1;
      continue;
    }

    index += 1;
    if (next === "n") {
      output += "\n";
      continue;
    }
    if (next === "r") {
      output += "\r";
      continue;
    }
    if (next === "t") {
      output += "\t";
      continue;
    }
    if (next === "b") {
      output += "\b";
      continue;
    }
    if (next === "f") {
      output += "\f";
      continue;
    }
    if (next === "\n" || next === "\r") {
      continue;
    }

    output += next;
  }

  return output;
}

function decodePdfStringToken(token: string): string {
  if (token.startsWith("(") && token.endsWith(")")) {
    return decodePdfLiteralString(token);
  }

  if (token.startsWith("<") && token.endsWith(">")) {
    return decodePdfHexString(token);
  }

  return "";
}

function decodePdfStream(dictionary: string, rawStream: Buffer): Buffer | null {
  const stream = trimTrailingLineBreaks(rawStream);
  if (!dictionary.includes("/Filter")) {
    return stream;
  }

  if (dictionary.includes("/FlateDecode")) {
    try {
      return inflateSync(stream);
    } catch {
      try {
        return inflateRawSync(stream);
      } catch {
        return null;
      }
    }
  }

  return stream;
}

function extractStreamText(content: string): string[] {
  const fragments: string[] = [];
  const textBlocks = content.match(/BT[\s\S]*?ET/g) ?? [];
  const sources = textBlocks.length > 0 ? textBlocks : [content];
  const directTokenRegex = /(\((?:\\.|[^\\()])*\)|<[\da-fA-F\s]+>)\s*(?:Tj|['"])/g;
  const arrayTokenRegex = /\[((?:\\.|[\s\S])*?)\]\s*TJ/g;
  const stringTokenRegex = /\((?:\\.|[^\\()])*\)|<[\da-fA-F\s]+>/g;

  for (const source of sources) {
    directTokenRegex.lastIndex = 0;
    arrayTokenRegex.lastIndex = 0;
    let directMatch: RegExpExecArray | null = directTokenRegex.exec(source);
    while (directMatch) {
      fragments.push(decodePdfStringToken(directMatch[1]));
      directMatch = directTokenRegex.exec(source);
    }

    let arrayMatch: RegExpExecArray | null = arrayTokenRegex.exec(source);
    while (arrayMatch) {
      const arrayBody = arrayMatch[1];
      stringTokenRegex.lastIndex = 0;
      let tokenMatch: RegExpExecArray | null = stringTokenRegex.exec(arrayBody);
      while (tokenMatch) {
        fragments.push(decodePdfStringToken(tokenMatch[0]));
        tokenMatch = stringTokenRegex.exec(arrayBody);
      }
      arrayMatch = arrayTokenRegex.exec(source);
    }
  }

  return fragments;
}

function uniqueCleanText(values: string[]): string[] {
  const output: string[] = [];
  const seen = new Set<string>();

  for (const raw of values) {
    const normalized = raw
      .replace(/\s+/g, " ")
      .replace(/[^\x09\x20-\x7e]+/g, "")
      .trim();

    if (!normalized || normalized.length < 2 || !/[a-zA-Z0-9]/.test(normalized)) {
      continue;
    }

    const key = normalized.toLowerCase();
    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    output.push(normalized);
    if (output.length >= 600) {
      break;
    }
  }

  return output;
}

function extractPdfTextLines(input: Buffer): string[] {
  const source = input.toString("latin1");
  const objectRegex = /\b\d+\s+\d+\s+obj\b([\s\S]*?)\bendobj\b/g;
  const fragments: string[] = [];

  let objectMatch: RegExpExecArray | null = objectRegex.exec(source);
  while (objectMatch) {
    const body = objectMatch[1];
    const streamIndex = body.indexOf("stream");
    const endstreamIndex = streamIndex === -1 ? -1 : body.indexOf("endstream", streamIndex + 6);

    if (streamIndex !== -1 && endstreamIndex !== -1) {
      let streamStart = streamIndex + 6;
      if (body[streamStart] === "\r" && body[streamStart + 1] === "\n") {
        streamStart += 2;
      } else if (body[streamStart] === "\n" || body[streamStart] === "\r") {
        streamStart += 1;
      }

      const dictionary = body.slice(0, streamIndex);
      const rawStream = Buffer.from(body.slice(streamStart, endstreamIndex), "latin1");
      const decoded = decodePdfStream(dictionary, rawStream);
      if (decoded) {
        fragments.push(...extractStreamText(decoded.toString("latin1")));
      }
    }

    objectMatch = objectRegex.exec(source);
  }

  const extracted = uniqueCleanText(fragments);
  if (extracted.length > 0) {
    return extracted;
  }

  const fallback = source.match(/[a-zA-Z0-9][a-zA-Z0-9 .,;:()_/\-]{5,}/g) ?? [];
  return uniqueCleanText(fallback);
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function xmlUnescape(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function htmlAttributeUnescape(value: string): string {
  return xmlUnescape(value.replace(/&nbsp;/g, " "));
}

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

function buildCorePropsXml(): string {
  const now = new Date().toISOString();
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>PDF conversion output</dc:title>
  <dc:creator>iHatePDF</dc:creator>
  <cp:lastModifiedBy>iHatePDF</cp:lastModifiedBy>
  <dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created>
  <dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified>
</cp:coreProperties>`;
}

function buildAppPropsXml(application: string): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">
  <Application>${xmlEscape(application)}</Application>
</Properties>`;
}

function pointsToEmu(value: number): number {
  return Math.max(1, Math.round(value * EMUS_PER_POINT));
}

function pointsToTwips(value: number): number {
  return Math.max(1, Math.round(value * TWIPS_PER_POINT));
}

function scaleToFit(
  widthPt: number,
  heightPt: number,
  maxWidthPt: number,
  maxHeightPt: number
): { widthPt: number; heightPt: number } {
  const safeWidth = Math.max(widthPt, 1);
  const safeHeight = Math.max(heightPt, 1);
  const scale = Math.min(maxWidthPt / safeWidth, maxHeightPt / safeHeight, 1);
  return {
    widthPt: safeWidth * scale,
    heightPt: safeHeight * scale
  };
}

function sanitizeSheetName(value: string): string {
  const normalized = value.replace(/[\\/*?:[\]]/g, " ").replace(/\s+/g, " ").trim();
  return (normalized || "Page").slice(0, 31);
}

async function renderPdfPages(inputBuffer: Buffer): Promise<RenderedPdfPage[]> {
  const source = await PDFDocument.load(inputBuffer, { ignoreEncryption: true });
  const pageSizes = source.getPages().map((page, index) => ({
    pageNumber: index + 1,
    widthPt: page.getWidth(),
    heightPt: page.getHeight()
  }));

  if (pageSizes.length === 0) {
    throw new Error("The uploaded PDF does not contain any pages.");
  }

  return withTempDir(async (dir) => {
    const inputPath = resolve(dir, "source.pdf");
    const outputPrefix = resolve(dir, "page");
    await writeFile(inputPath, inputBuffer);
    await runCommand(env.PDFTOPPM_BIN, ["-png", "-r", String(env.PDF_RENDER_DPI), inputPath, outputPrefix]);

    const pageFiles = (await readdir(dir))
      .map((fileName) => {
        const match = /^page-(\d+)\.png$/i.exec(fileName);
        return match ? { fileName, pageNumber: Number(match[1]) } : null;
      })
      .filter((value): value is { fileName: string; pageNumber: number } => value !== null)
      .sort((left, right) => left.pageNumber - right.pageNumber);

    if (pageFiles.length !== pageSizes.length) {
      throw new Error(
        `PDF rendering produced ${pageFiles.length} page image(s) for a ${pageSizes.length}-page PDF.`
      );
    }

    return Promise.all(
      pageFiles.map(async ({ fileName, pageNumber }) => {
        const page = pageSizes[pageNumber - 1];
        return {
          pageNumber,
          widthPt: page.widthPt,
          heightPt: page.heightPt,
          imageBuffer: await readFile(resolve(dir, fileName)),
          imageFileName: `page-${pageNumber}.png`
        };
      })
    );
  });
}

async function findTextReplacementMatches(
  inputBuffer: Buffer,
  replacements: EditPayload["textReplacementEdits"]
): Promise<TextReplacementMatch[]> {
  if (replacements.length === 0) {
    return [];
  }

  return withTempDir(async (dir) => {
    const inputPath = resolve(dir, "source.pdf");
    const htmlPath = resolve(dir, "text.html");
    await writeFile(inputPath, inputBuffer);
    await runCommand(env.PDFTOTEXT_BIN, ["-bbox", inputPath, htmlPath]);
    const html = await readFile(htmlPath, "utf8");
    const pageRegex = /<page\b[^>]*\bnumber="(\d+)"[^>]*\bwidth="([\d.]+)"[^>]*\bheight="([\d.]+)"[^>]*>([\s\S]*?)<\/page>/g;
    const matches: TextReplacementMatch[] = [];
    let pageMatch: RegExpExecArray | null = pageRegex.exec(html);

    while (pageMatch) {
      const pageNumber = Number(pageMatch[1]);
      const pageHeight = Number(pageMatch[3]);
      const pageBody = pageMatch[4];
      const wordRegex = /<word\b[^>]*\bxMin="([\d.]+)"[^>]*\byMin="([\d.]+)"[^>]*\bxMax="([\d.]+)"[^>]*\byMax="([\d.]+)"[^>]*>([\s\S]*?)<\/word>/g;
      const words: Array<{ text: string; xMin: number; yMin: number; xMax: number; yMax: number }> = [];
      let wordMatch: RegExpExecArray | null = wordRegex.exec(pageBody);

      while (wordMatch) {
        words.push({
          xMin: Number(wordMatch[1]),
          yMin: Number(wordMatch[2]),
          xMax: Number(wordMatch[3]),
          yMax: Number(wordMatch[4]),
          text: htmlAttributeUnescape(wordMatch[5]).trim()
        });
        wordMatch = wordRegex.exec(pageBody);
      }

      for (const replacement of replacements) {
        if (replacement.page && replacement.page !== pageNumber) {
          continue;
        }

        const needle = replacement.matchCase ? replacement.find : replacement.find.toLowerCase();
        for (let start = 0; start < words.length; start += 1) {
          let phrase = "";
          for (let end = start; end < Math.min(words.length, start + 16); end += 1) {
            phrase = `${phrase}${phrase ? " " : ""}${words[end].text}`;
            const candidate = replacement.matchCase ? phrase : phrase.toLowerCase();
            if (candidate === needle) {
              const selected = words.slice(start, end + 1);
              const xMin = Math.min(...selected.map((word) => word.xMin));
              const yMin = Math.min(...selected.map((word) => word.yMin));
              const xMax = Math.max(...selected.map((word) => word.xMax));
              const yMax = Math.max(...selected.map((word) => word.yMax));
              matches.push({
                page: pageNumber,
                x: xMin,
                y: pageHeight - yMax,
                width: xMax - xMin,
                height: yMax - yMin,
                replacement
              });
              break;
            }
            if (!needle.startsWith(candidate)) {
              break;
            }
          }
        }
      }

      pageMatch = pageRegex.exec(html);
    }

    return matches;
  });
}

async function applyTrueRedactions(inputBuffer: Buffer, redactions: EditPayload["redactionEdits"]): Promise<Buffer> {
  if (redactions.length === 0) {
    return inputBuffer;
  }

  const source = await PDFDocument.load(inputBuffer, { ignoreEncryption: true });
  const pageCount = source.getPageCount();
  const redactionsByPage = new Map<number, EditPayload["redactionEdits"]>();
  for (const redaction of redactions) {
    if (redaction.page > pageCount) {
      throw new Error(`Invalid redaction page ${redaction.page}. PDF has ${pageCount} page(s).`);
    }
    redactionsByPage.set(redaction.page, [...(redactionsByPage.get(redaction.page) ?? []), redaction]);
  }

  const renderedPages = await renderPdfPages(inputBuffer);
  const redactedPdf = await PDFDocument.create();

  for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
    const pageNumber = pageIndex + 1;
    const pageRedactions = redactionsByPage.get(pageNumber);

    if (!pageRedactions?.length) {
      const [copiedPage] = await redactedPdf.copyPages(source, [pageIndex]);
      redactedPdf.addPage(copiedPage);
      continue;
    }

    const rendered = renderedPages[pageIndex];
    const scale = env.PDF_RENDER_DPI / 72;
    const composites = pageRedactions.map((redaction) => {
      const color = parseHexColor(redaction.color);
      const width = Math.max(1, Math.round(redaction.width * scale));
      const height = Math.max(1, Math.round(redaction.height * scale));
      const svg = `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" fill="rgb(${color.red},${color.green},${color.blue})"/></svg>`;
      return {
        input: Buffer.from(svg),
        left: Math.max(0, Math.round(redaction.x * scale)),
        top: Math.max(0, Math.round((rendered.heightPt - redaction.y - redaction.height) * scale))
      };
    });

    const redactedImageBuffer = await sharp(rendered.imageBuffer).composite(composites).png().toBuffer();
    const embeddedPage = await redactedPdf.embedPng(redactedImageBuffer);
    const page = redactedPdf.addPage([rendered.widthPt, rendered.heightPt]);
    page.drawImage(embeddedPage, {
      x: 0,
      y: 0,
      width: rendered.widthPt,
      height: rendered.heightPt
    });
  }

  return Buffer.from(await redactedPdf.save());
}

async function renderPdfPagesAsJpegs(inputBuffer: Buffer): Promise<RenderedJpegPage[]> {
  const source = await PDFDocument.load(inputBuffer, { ignoreEncryption: true });
  const pageCount = source.getPageCount();

  if (pageCount === 0) {
    throw new Error("The uploaded PDF does not contain any pages.");
  }

  return withTempDir(async (dir) => {
    const inputPath = resolve(dir, "source.pdf");
    const outputPrefix = resolve(dir, "page");
    await writeFile(inputPath, inputBuffer);
    await runCommand(env.PDFTOPPM_BIN, [
      "-jpeg",
      "-r",
      String(env.PDF_RENDER_DPI),
      inputPath,
      outputPrefix
    ]);

    const pageFiles = (await readdir(dir))
      .map((fileName) => {
        const match = /^page-(\d+)\.jpg$/i.exec(fileName);
        return match ? { fileName, pageNumber: Number(match[1]) } : null;
      })
      .filter((value): value is { fileName: string; pageNumber: number } => value !== null)
      .sort((left, right) => left.pageNumber - right.pageNumber);

    if (pageFiles.length !== pageCount) {
      throw new Error(
        `PDF rendering produced ${pageFiles.length} image(s) for a ${pageCount}-page PDF.`
      );
    }

    return Promise.all(
      pageFiles.map(async ({ fileName, pageNumber }) => ({
        pageNumber,
        imageBuffer: await readFile(resolve(dir, fileName)),
        imageFileName: `page-${pageNumber}.jpg`
      }))
    );
  });
}

function wordImageParagraphXml(
  relId: string,
  docPrId: number,
  imageName: string,
  widthEmu: number,
  heightEmu: number
): string {
  return `<w:p>
  <w:r>
    <w:drawing>
      <wp:inline distT="0" distB="0" distL="0" distR="0" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
        <wp:extent cx="${widthEmu}" cy="${heightEmu}"/>
        <wp:docPr id="${docPrId}" name="${xmlEscape(imageName)}"/>
        <wp:cNvGraphicFramePr>
          <a:graphicFrameLocks noChangeAspect="1"/>
        </wp:cNvGraphicFramePr>
        <a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
          <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
            <pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
              <pic:nvPicPr>
                <pic:cNvPr id="${docPrId}" name="${xmlEscape(imageName)}"/>
                <pic:cNvPicPr/>
              </pic:nvPicPr>
              <pic:blipFill>
                <a:blip r:embed="${relId}"/>
                <a:stretch>
                  <a:fillRect/>
                </a:stretch>
              </pic:blipFill>
              <pic:spPr>
                <a:xfrm>
                  <a:off x="0" y="0"/>
                  <a:ext cx="${widthEmu}" cy="${heightEmu}"/>
                </a:xfrm>
                <a:prstGeom prst="rect">
                  <a:avLst/>
                </a:prstGeom>
              </pic:spPr>
            </pic:pic>
          </a:graphicData>
        </a:graphic>
      </wp:inline>
    </w:drawing>
  </w:r>
</w:p>`;
}

async function createDocxFromRenderedPages(pages: RenderedPdfPage[]): Promise<Buffer> {
  const zip = new JSZip();
  const maxWidthPt = Math.max(...pages.map((page) => page.widthPt));
  const maxHeightPt = Math.max(...pages.map((page) => page.heightPt));
  const pageBodyXml = pages
    .map((page, index) => {
      const scaled = scaleToFit(page.widthPt, page.heightPt, maxWidthPt, maxHeightPt);
      const imageParagraph = wordImageParagraphXml(
        `rId${index + 1}`,
        index + 1,
        page.imageFileName,
        pointsToEmu(scaled.widthPt),
        pointsToEmu(scaled.heightPt)
      );
      const pageBreak = index < pages.length - 1 ? `<w:p><w:r><w:br w:type="page"/></w:r></w:p>` : "";
      return `${imageParagraph}${pageBreak}`;
    })
    .join("");

  const imageRelationships = pages
    .map(
      (page, index) =>
        `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${page.imageFileName}"/>`
    )
    .join("");

  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="${PNG_MIME_TYPE}"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
  <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>`
  );

  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`
  );

  zip.file(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
  <w:body>
    ${pageBodyXml}
    <w:sectPr>
      <w:pgSz w:w="${pointsToTwips(maxWidthPt)}" w:h="${pointsToTwips(maxHeightPt)}"/>
      <w:pgMar w:top="0" w:right="0" w:bottom="0" w:left="0" w:header="0" w:footer="0" w:gutter="0"/>
    </w:sectPr>
  </w:body>
</w:document>`
  );

  zip.file(
    "word/_rels/document.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${imageRelationships}
</Relationships>`
  );

  for (const page of pages) {
    zip.file(`word/media/${page.imageFileName}`, page.imageBuffer);
  }

  zip.file("docProps/core.xml", buildCorePropsXml());
  zip.file("docProps/app.xml", buildAppPropsXml("iHatePDF Word Export"));

  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

function slideImageXml(
  relId: string,
  imageName: string,
  pageNumber: number,
  xEmu: number,
  yEmu: number,
  widthEmu: number,
  heightEmu: number
): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr>
        <p:cNvPr id="1" name=""/>
        <p:cNvGrpSpPr/>
        <p:nvPr/>
      </p:nvGrpSpPr>
      <p:grpSpPr>
        <a:xfrm>
          <a:off x="0" y="0"/>
          <a:ext cx="0" cy="0"/>
          <a:chOff x="0" y="0"/>
          <a:chExt cx="0" cy="0"/>
        </a:xfrm>
      </p:grpSpPr>
      <p:pic>
        <p:nvPicPr>
          <p:cNvPr id="2" name="${xmlEscape(`Page ${pageNumber}`)}"/>
          <p:cNvPicPr/>
          <p:nvPr/>
        </p:nvPicPr>
        <p:blipFill>
          <a:blip r:embed="${relId}"/>
          <a:stretch>
            <a:fillRect/>
          </a:stretch>
        </p:blipFill>
        <p:spPr>
          <a:xfrm>
            <a:off x="${xEmu}" y="${yEmu}"/>
            <a:ext cx="${widthEmu}" cy="${heightEmu}"/>
          </a:xfrm>
          <a:prstGeom prst="rect">
            <a:avLst/>
          </a:prstGeom>
        </p:spPr>
      </p:pic>
    </p:spTree>
  </p:cSld>
  <p:clrMapOvr>
    <a:masterClrMapping/>
  </p:clrMapOvr>
</p:sld>`;
}

async function createPptxFromRenderedPages(pages: RenderedPdfPage[]): Promise<Buffer> {
  const zip = new JSZip();
  const maxWidthPt = Math.max(...pages.map((page) => page.widthPt));
  const maxHeightPt = Math.max(...pages.map((page) => page.heightPt));
  const slideOverrides = pages
    .map(
      (page) =>
        `<Override PartName="/ppt/slides/slide${page.pageNumber}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`
    )
    .join("");

  const slideIdXml = pages
    .map(
      (page, index) => `<p:sldId id="${256 + index}" r:id="rId${index + 1}"/>`
    )
    .join("");

  const slideRelXml = pages
    .map(
      (page, index) =>
        `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${page.pageNumber}.xml"/>`
    )
    .join("");

  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="${PNG_MIME_TYPE}"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  ${slideOverrides}
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
  <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>`
  );

  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`
  );

  zip.file(
    "ppt/presentation.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldIdLst>
    ${slideIdXml}
  </p:sldIdLst>
  <p:sldSz cx="${pointsToEmu(maxWidthPt)}" cy="${pointsToEmu(maxHeightPt)}"/>
  <p:notesSz cx="6858000" cy="9144000"/>
</p:presentation>`
  );

  zip.file(
    "ppt/_rels/presentation.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${slideRelXml}
</Relationships>`
  );

  for (const page of pages) {
    const scaled = scaleToFit(page.widthPt, page.heightPt, maxWidthPt, maxHeightPt);
    const xPt = (maxWidthPt - scaled.widthPt) / 2;
    const yPt = (maxHeightPt - scaled.heightPt) / 2;
    zip.file(
      `ppt/slides/slide${page.pageNumber}.xml`,
      slideImageXml(
        "rId1",
        page.imageFileName,
        page.pageNumber,
        pointsToEmu(xPt),
        pointsToEmu(yPt),
        pointsToEmu(scaled.widthPt),
        pointsToEmu(scaled.heightPt)
      )
    );
    zip.file(
      `ppt/slides/_rels/slide${page.pageNumber}.xml.rels`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${page.imageFileName}"/>
</Relationships>`
    );
    zip.file(`ppt/media/${page.imageFileName}`, page.imageBuffer);
  }

  zip.file("docProps/core.xml", buildCorePropsXml());
  zip.file("docProps/app.xml", buildAppPropsXml("iHatePDF PowerPoint Export"));

  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

async function createXlsxFromRenderedPages(pages: RenderedPdfPage[]): Promise<Buffer> {
  const zip = new JSZip();
  const worksheetOverrides = pages
    .map(
      (page) =>
        `<Override PartName="/xl/worksheets/sheet${page.pageNumber}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
    )
    .join("");
  const drawingOverrides = pages
    .map(
      (page) =>
        `<Override PartName="/xl/drawings/drawing${page.pageNumber}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>`
    )
    .join("");
  const sheetsXml = pages
    .map(
      (page) =>
        `<sheet name="${xmlEscape(sanitizeSheetName(`Page ${page.pageNumber}`))}" sheetId="${page.pageNumber}" r:id="rId${page.pageNumber}"/>`
    )
    .join("");
  const workbookRelsXml = pages
    .map(
      (page) =>
        `<Relationship Id="rId${page.pageNumber}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${page.pageNumber}.xml"/>`
    )
    .join("");

  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="${PNG_MIME_TYPE}"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  ${worksheetOverrides}
  ${drawingOverrides}
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
  <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>`
  );

  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`
  );

  zip.file(
    "xl/workbook.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <bookViews>
    <workbookView xWindow="0" yWindow="0" windowWidth="24000" windowHeight="15000"/>
  </bookViews>
  <sheets>
    ${sheetsXml}
  </sheets>
</workbook>`
  );

  zip.file(
    "xl/_rels/workbook.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${workbookRelsXml}
</Relationships>`
  );

  for (const page of pages) {
    zip.file(
      `xl/worksheets/sheet${page.pageNumber}.xml`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <dimension ref="A1"/>
  <sheetViews>
    <sheetView workbookViewId="0"/>
  </sheetViews>
  <sheetFormatPr defaultRowHeight="15"/>
  <sheetData/>
  <pageMargins left="0.2" right="0.2" top="0.2" bottom="0.2" header="0" footer="0"/>
  <drawing r:id="rId1"/>
</worksheet>`
    );
    zip.file(
      `xl/worksheets/_rels/sheet${page.pageNumber}.xml.rels`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing${page.pageNumber}.xml"/>
</Relationships>`
    );
    zip.file(
      `xl/drawings/drawing${page.pageNumber}.xml`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <xdr:oneCellAnchor>
    <xdr:from>
      <xdr:col>0</xdr:col>
      <xdr:colOff>0</xdr:colOff>
      <xdr:row>0</xdr:row>
      <xdr:rowOff>0</xdr:rowOff>
    </xdr:from>
    <xdr:ext cx="${pointsToEmu(page.widthPt)}" cy="${pointsToEmu(page.heightPt)}"/>
    <xdr:pic>
      <xdr:nvPicPr>
        <xdr:cNvPr id="${page.pageNumber}" name="${xmlEscape(page.imageFileName)}"/>
        <xdr:cNvPicPr/>
      </xdr:nvPicPr>
      <xdr:blipFill>
        <a:blip r:embed="rId1" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/>
        <a:stretch>
          <a:fillRect/>
        </a:stretch>
      </xdr:blipFill>
      <xdr:spPr>
        <a:xfrm>
          <a:off x="0" y="0"/>
          <a:ext cx="${pointsToEmu(page.widthPt)}" cy="${pointsToEmu(page.heightPt)}"/>
        </a:xfrm>
        <a:prstGeom prst="rect">
          <a:avLst/>
        </a:prstGeom>
      </xdr:spPr>
    </xdr:pic>
    <xdr:clientData/>
  </xdr:oneCellAnchor>
</xdr:wsDr>`
    );
    zip.file(
      `xl/drawings/_rels/drawing${page.pageNumber}.xml.rels`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${page.imageFileName}"/>
</Relationships>`
    );
    zip.file(`xl/media/${page.imageFileName}`, page.imageBuffer);
  }

  zip.file("docProps/core.xml", buildCorePropsXml());
  zip.file("docProps/app.xml", buildAppPropsXml("iHatePDF Excel Export"));

  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

async function createDocxBuffer(textLines: string[]): Promise<Buffer> {
  const zip = new JSZip();
  const lines = textLines.length > 0 ? textLines : ["No extractable text was found in this PDF."];
  const paragraphs = lines
    .slice(0, 1200)
    .map(
      (line) =>
        `<w:p><w:r><w:t xml:space="preserve">${xmlEscape(line)}</w:t></w:r></w:p>`
    )
    .join("");

  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
  <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>`
  );

  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`
  );

  zip.file(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${paragraphs}
    <w:sectPr>
      <w:pgSz w:w="12240" w:h="15840"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/>
    </w:sectPr>
  </w:body>
</w:document>`
  );

  zip.file(
    "word/_rels/document.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>`
  );

  zip.file("docProps/core.xml", buildCorePropsXml());
  zip.file("docProps/app.xml", buildAppPropsXml("iHatePDF Word Export"));

  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

function toExcelColumnName(index: number): string {
  let value = index + 1;
  let output = "";
  while (value > 0) {
    const mod = (value - 1) % 26;
    output = `${String.fromCharCode(65 + mod)}${output}`;
    value = Math.floor((value - 1) / 26);
  }
  return output;
}

function splitLineIntoColumns(value: string): string[] {
  if (value.includes("\t")) {
    return value.split("\t").map((item) => item.trim()).filter(Boolean);
  }

  if (value.includes(",")) {
    return value.split(",").map((item) => item.trim()).filter(Boolean);
  }

  if (value.includes(";")) {
    return value.split(";").map((item) => item.trim()).filter(Boolean);
  }

  if (value.includes("|")) {
    return value.split("|").map((item) => item.trim()).filter(Boolean);
  }

  return [value];
}

async function createXlsxBuffer(textLines: string[]): Promise<Buffer> {
  const zip = new JSZip();
  const lines = textLines.length > 0 ? textLines.slice(0, 600) : ["No extractable text was found in this PDF."];
  const parsedRows = lines.map(splitLineIntoColumns);
  const detectedColumns = Math.max(1, ...parsedRows.map((row) => row.length));
  const maxColumns = Math.min(8, detectedColumns);
  const headerRow =
    maxColumns === 1
      ? ["Extracted text"]
      : Array.from({ length: maxColumns }, (_, index) => `Column ${index + 1}`);

  const rows = [headerRow, ...parsedRows.map((row) => row.slice(0, maxColumns))];
  const rowXml = rows
    .map((row, rowIndex) => {
      const cells = row
        .map((value, columnIndex) => {
          const ref = `${toExcelColumnName(columnIndex)}${rowIndex + 1}`;
          return `<c r="${ref}" t="inlineStr"><is><t>${xmlEscape(value)}</t></is></c>`;
        })
        .join("");
      return `<row r="${rowIndex + 1}">${cells}</row>`;
    })
    .join("");

  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
  <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>`
  );

  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`
  );

  zip.file(
    "xl/workbook.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Extracted Data" sheetId="1" r:id="rId1"/>
  </sheets>
</workbook>`
  );

  zip.file(
    "xl/_rels/workbook.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>`
  );

  zip.file(
    "xl/worksheets/sheet1.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    ${rowXml}
  </sheetData>
</worksheet>`
  );

  zip.file("docProps/core.xml", buildCorePropsXml());
  zip.file("docProps/app.xml", buildAppPropsXml("iHatePDF Excel Export"));

  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

function slideXml(index: number, lines: string[]): string {
  const title = `PDF Slide ${index}`;
  const paragraphXml = lines
    .map(
      (line) =>
        `<a:p><a:r><a:rPr lang="en-US" sz="1800"/><a:t>${xmlEscape(line)}</a:t></a:r><a:endParaRPr lang="en-US" sz="1800"/></a:p>`
    )
    .join("");

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr>
        <p:cNvPr id="1" name=""/>
        <p:cNvGrpSpPr/>
        <p:nvPr/>
      </p:nvGrpSpPr>
      <p:grpSpPr>
        <a:xfrm>
          <a:off x="0" y="0"/>
          <a:ext cx="0" cy="0"/>
          <a:chOff x="0" y="0"/>
          <a:chExt cx="0" cy="0"/>
        </a:xfrm>
      </p:grpSpPr>
      <p:sp>
        <p:nvSpPr>
          <p:cNvPr id="2" name="Title"/>
          <p:cNvSpPr/>
          <p:nvPr/>
        </p:nvSpPr>
        <p:spPr>
          <a:xfrm>
            <a:off x="457200" y="274638"/>
            <a:ext cx="8229600" cy="914400"/>
          </a:xfrm>
          <a:prstGeom prst="rect">
            <a:avLst/>
          </a:prstGeom>
        </p:spPr>
        <p:txBody>
          <a:bodyPr/>
          <a:lstStyle/>
          <a:p>
            <a:r>
              <a:rPr lang="en-US" sz="3200" b="1"/>
              <a:t>${xmlEscape(title)}</a:t>
            </a:r>
            <a:endParaRPr lang="en-US" sz="3200"/>
          </a:p>
        </p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr>
          <p:cNvPr id="3" name="Content"/>
          <p:cNvSpPr/>
          <p:nvPr/>
        </p:nvSpPr>
        <p:spPr>
          <a:xfrm>
            <a:off x="457200" y="1287788"/>
            <a:ext cx="8229600" cy="4937760"/>
          </a:xfrm>
          <a:prstGeom prst="rect">
            <a:avLst/>
          </a:prstGeom>
        </p:spPr>
        <p:txBody>
          <a:bodyPr wrap="square"/>
          <a:lstStyle/>
          ${paragraphXml}
        </p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
  <p:clrMapOvr>
    <a:masterClrMapping/>
  </p:clrMapOvr>
</p:sld>`;
}

async function createPptxBuffer(textLines: string[]): Promise<Buffer> {
  const zip = new JSZip();
  const lines = textLines.length > 0 ? textLines.slice(0, 320) : ["No extractable text was found in this PDF."];
  const slides = chunk(lines, 12).slice(0, 25);
  if (slides.length === 0) {
    slides.push(["No extractable text was found in this PDF."]);
  }

  const slideOverrides = slides
    .map(
      (_, index) =>
        `<Override PartName="/ppt/slides/slide${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`
    )
    .join("");

  const slideIdXml = slides
    .map(
      (_, index) =>
        `<p:sldId id="${256 + index}" r:id="rId${index + 1}"/>`
    )
    .join("");

  const slideRelXml = slides
    .map(
      (_, index) =>
        `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${index + 1}.xml"/>`
    )
    .join("");

  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  ${slideOverrides}
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
  <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>`
  );

  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`
  );

  zip.file(
    "ppt/presentation.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldIdLst>
    ${slideIdXml}
  </p:sldIdLst>
  <p:sldSz cx="9144000" cy="6858000" type="screen4x3"/>
  <p:notesSz cx="6858000" cy="9144000"/>
</p:presentation>`
  );

  zip.file(
    "ppt/_rels/presentation.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${slideRelXml}
</Relationships>`
  );

  for (let index = 0; index < slides.length; index += 1) {
    zip.file(`ppt/slides/slide${index + 1}.xml`, slideXml(index + 1, slides[index]));
  }

  zip.file("docProps/core.xml", buildCorePropsXml());
  zip.file("docProps/app.xml", buildAppPropsXml("iHatePDF PowerPoint Export"));

  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

async function loadOpenXmlZip(inputBuffer: Buffer, label: string): Promise<JSZip> {
  try {
    return await JSZip.loadAsync(inputBuffer);
  } catch {
    throw new Error(`Unsupported file format. Upload a valid ${label} file.`);
  }
}

function extractXmlTextTokens(content: string, tagName: string): string[] {
  const regex = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, "g");
  const output: string[] = [];
  let match: RegExpExecArray | null = regex.exec(content);
  while (match) {
    const normalized = xmlUnescape(match[1]).replace(/\s+/g, " ").trim();
    if (normalized) {
      output.push(normalized);
    }
    match = regex.exec(content);
  }
  return output;
}

function excelColumnToIndex(column: string): number {
  let value = 0;
  for (const char of column.toUpperCase()) {
    if (char < "A" || char > "Z") {
      continue;
    }
    value = value * 26 + (char.charCodeAt(0) - 64);
  }
  return Math.max(0, value - 1);
}

async function readXlsxSharedStrings(zip: JSZip): Promise<string[]> {
  const sharedStringsFile = zip.file("xl/sharedStrings.xml");
  if (!sharedStringsFile) {
    return [];
  }

  const sharedStringsXml = await sharedStringsFile.async("string");
  const stringItems = sharedStringsXml.match(/<si\b[\s\S]*?<\/si>/g) ?? [];
  return stringItems.map((item) => extractXmlTextTokens(item, "t").join(" ").trim());
}

function extractXlsxCellValue(cellAttributes: string, cellBody: string, sharedStrings: string[]): string {
  const type = cellAttributes.match(/\bt="([^"]+)"/)?.[1] ?? "";

  if (type === "inlineStr") {
    return extractXmlTextTokens(cellBody, "t").join(" ").trim();
  }

  if (type === "s") {
    const sharedIndex = Number(cellBody.match(/<v>([\s\S]*?)<\/v>/)?.[1] ?? "-1");
    if (Number.isInteger(sharedIndex) && sharedIndex >= 0 && sharedIndex < sharedStrings.length) {
      return sharedStrings[sharedIndex];
    }
    return "";
  }

  const scalarValue = cellBody.match(/<v>([\s\S]*?)<\/v>/)?.[1];
  if (scalarValue) {
    return xmlUnescape(scalarValue).replace(/\s+/g, " ").trim();
  }

  return extractXmlTextTokens(cellBody, "t").join(" ").trim();
}

function extractXlsxRowValues(rowXml: string, sharedStrings: string[]): string[] {
  const valuesByColumn = new Map<number, string>();
  const cellRegex = /<c\b([^>]*)>([\s\S]*?)<\/c>|<c\b([^>]*)\/>/g;
  let nextColumn = 0;
  let cellMatch: RegExpExecArray | null = cellRegex.exec(rowXml);

  while (cellMatch) {
    const attributes = cellMatch[1] ?? cellMatch[3] ?? "";
    const cellBody = cellMatch[2] ?? "";
    const ref = attributes.match(/\br="([A-Z]+)\d+"/i)?.[1];
    const column = ref ? excelColumnToIndex(ref) : nextColumn;
    nextColumn = Math.max(nextColumn, column + 1);

    const value = extractXlsxCellValue(attributes, cellBody, sharedStrings);
    if (value) {
      valuesByColumn.set(column, value);
    }

    cellMatch = cellRegex.exec(rowXml);
  }

  if (valuesByColumn.size === 0) {
    return [];
  }

  const maxColumn = Math.max(...Array.from(valuesByColumn.keys()));
  const row = Array.from({ length: maxColumn + 1 }, (_, index) => valuesByColumn.get(index) ?? "");
  while (row.length > 0 && row[row.length - 1] === "") {
    row.pop();
  }
  return row.filter(Boolean);
}

async function extractXlsxTextLines(inputBuffer: Buffer): Promise<string[]> {
  const zip = await loadOpenXmlZip(inputBuffer, "Excel (.xlsx)");
  const sharedStrings = await readXlsxSharedStrings(zip);
  const worksheetPaths = Object.keys(zip.files)
    .filter((path) => /^xl\/worksheets\/[^/]+\.xml$/.test(path))
    .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));

  const rows: string[] = [];

  for (const worksheetPath of worksheetPaths) {
    const worksheet = zip.file(worksheetPath);
    if (!worksheet) {
      continue;
    }

    const worksheetXml = await worksheet.async("string");
    const rowMatches = worksheetXml.match(/<row\b[^>]*>[\s\S]*?<\/row>/g) ?? [];

    for (const rowXml of rowMatches) {
      const rowValues = extractXlsxRowValues(rowXml, sharedStrings);
      if (rowValues.length > 0) {
        rows.push(rowValues.join("\t"));
      }

      if (rows.length >= 2200) {
        return uniqueCleanText(rows);
      }
    }
  }

  return uniqueCleanText(rows);
}

async function extractPptxTextLines(inputBuffer: Buffer): Promise<string[]> {
  const zip = await loadOpenXmlZip(inputBuffer, "PowerPoint (.pptx)");
  const slidePaths = Object.keys(zip.files)
    .filter((path) => /^ppt\/slides\/slide\d+\.xml$/.test(path))
    .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));

  const lines: string[] = [];

  for (let index = 0; index < slidePaths.length; index += 1) {
    const slide = zip.file(slidePaths[index]);
    if (!slide) {
      continue;
    }

    const slideXml = await slide.async("string");
    const paragraphs = slideXml.match(/<a:p\b[\s\S]*?<\/a:p>/g) ?? [];
    const paragraphLines = paragraphs
      .map((paragraph) => extractXmlTextTokens(paragraph, "a:t").join(" ").trim())
      .filter((paragraph) => paragraph.length > 0);

    if (paragraphLines.length === 0) {
      continue;
    }

    lines.push(`Slide ${index + 1}`);
    lines.push(...paragraphLines);
    if (lines.length >= 2200) {
      return uniqueCleanText(lines);
    }
  }

  return uniqueCleanText(lines);
}

async function extractDocxTextLines(inputBuffer: Buffer): Promise<string[]> {
  const zip = await loadOpenXmlZip(inputBuffer, "Word (.docx)");
  const documentFile = zip.file("word/document.xml");
  if (!documentFile) {
    throw new Error("Unsupported file format. Upload a valid Word (.docx) file.");
  }

  const documentXml = await documentFile.async("string");
  const paragraphMatches = documentXml.match(/<w:p\b[\s\S]*?<\/w:p>/g) ?? [];
  const lines: string[] = [];

  for (const paragraph of paragraphMatches) {
    const text = extractXmlTextTokens(paragraph, "w:t").join(" ").trim();
    if (text) {
      lines.push(text);
    }

    if (lines.length >= 2200) {
      return uniqueCleanText(lines);
    }
  }

  return uniqueCleanText(lines);
}

function wrapTextLine(value: string, maxLength: number): string[] {
  if (value.length <= maxLength) {
    return [value];
  }

  const words = value.split(/\s+/).filter(Boolean);
  if (words.length === 0) {
    return [value.slice(0, maxLength)];
  }

  const lines: string[] = [];
  let current = "";

  for (const word of words) {
    const next = current ? `${current} ${word}` : word;
    if (next.length <= maxLength) {
      current = next;
      continue;
    }

    if (current) {
      lines.push(current);
    }

    if (word.length > maxLength) {
      lines.push(word.slice(0, maxLength));
      current = word.slice(maxLength);
      continue;
    }

    current = word;
  }

  if (current) {
    lines.push(current);
  }

  return lines.length > 0 ? lines : [value.slice(0, maxLength)];
}

async function createTextPdfBuffer(textLines: string[]): Promise<Buffer> {
  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const pageWidth = 612;
  const pageHeight = 792;
  const margin = 48;
  const fontSize = 11;
  const lineHeight = 15;
  const maxWidth = pageWidth - margin * 2;
  const lines = textLines.length > 0 ? textLines.slice(0, 2400) : ["No extractable text was found."];

  let page = pdfDoc.addPage([pageWidth, pageHeight]);
  let y = pageHeight - margin;

  for (const rawLine of lines) {
    const normalizedLine = rawLine.replace(/\s+/g, " ").trim();
    if (!normalizedLine) {
      continue;
    }

    const wrappedLines = wrapTextLine(normalizedLine, 100);
    for (const line of wrappedLines) {
      let output = line;
      while (font.widthOfTextAtSize(output, fontSize) > maxWidth && output.length > 1) {
        output = output.slice(0, -1);
      }

      if (y < margin + lineHeight) {
        page = pdfDoc.addPage([pageWidth, pageHeight]);
        y = pageHeight - margin;
      }

      page.drawText(output, {
        x: margin,
        y,
        size: fontSize,
        font,
        color: rgb(0, 0, 0)
      });
      y -= lineHeight;
    }
  }

  return Buffer.from(await pdfDoc.save());
}

function parseHexColor(value: string): { red: number; green: number; blue: number } {
  const raw = value.replace("#", "");
  const hex =
    raw.length === 3
      ? `${raw[0]}${raw[0]}${raw[1]}${raw[1]}${raw[2]}${raw[2]}`
      : raw.padEnd(6, "0").slice(0, 6);

  return {
    red: parseInt(hex.slice(0, 2), 16),
    green: parseInt(hex.slice(2, 4), 16),
    blue: parseInt(hex.slice(4, 6), 16)
  };
}

function resolveStandardFont(textEdit: EditPayload["textEdits"][number]): StandardFonts {
  if (textEdit.fontFamily === "serif" || textEdit.fontFamily === "source-serif") {
    if (textEdit.bold && textEdit.italic) {
      return StandardFonts.TimesRomanBoldItalic;
    }
    if (textEdit.bold) {
      return StandardFonts.TimesRomanBold;
    }
    if (textEdit.italic) {
      return StandardFonts.TimesRomanItalic;
    }
    return StandardFonts.TimesRoman;
  }

  if (textEdit.fontFamily === "mono" || textEdit.fontFamily === "roboto-mono") {
    if (textEdit.bold && textEdit.italic) {
      return StandardFonts.CourierBoldOblique;
    }
    if (textEdit.bold) {
      return StandardFonts.CourierBold;
    }
    if (textEdit.italic) {
      return StandardFonts.CourierOblique;
    }
    return StandardFonts.Courier;
  }

  if (textEdit.bold && textEdit.italic) {
    return StandardFonts.HelveticaBoldOblique;
  }
  if (textEdit.bold) {
    return StandardFonts.HelveticaBold;
  }
  if (textEdit.italic) {
    return StandardFonts.HelveticaOblique;
  }
  return StandardFonts.Helvetica;
}

function wrapPdfText(text: string, font: PDFFont, fontSize: number, maxWidth: number): string[] {
  const output: string[] = [];
  for (const rawLine of text.replace(/\r\n/g, "\n").split("\n")) {
    const words = rawLine.split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      output.push("");
      continue;
    }

    let line = "";
    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, fontSize) <= maxWidth || !line) {
        line = candidate;
        continue;
      }
      output.push(line);
      line = word;
    }
    output.push(line);
  }
  return output;
}

function decodeDataUrl(dataUrl: string): Buffer {
  const [, payload = dataUrl] = dataUrl.split(",", 2);
  return Buffer.from(payload, "base64");
}

function addPdfAnnotation(
  page: ReturnType<PDFDocument["getPages"]>[number],
  annotation: Record<string, unknown>,
  contents = ""
): void {
  const context = page.doc.context;
  const annotationDict = context.obj({
    Type: "Annot",
    F: 4,
    ...annotation
  });
  annotationDict.set(PDFName.of("Contents"), PDFString.of(contents));
  const annotationRef = context.register(annotationDict);
  page.node.addAnnot(annotationRef);
}

function annotationColor(hexColor: string): [number, number, number] {
  const color = parseHexColor(hexColor);
  return [color.red / 255, color.green / 255, color.blue / 255];
}

function addTextEditAnnotation(page: ReturnType<PDFDocument["getPages"]>[number], item: EditPayload["textEdits"][number]): void {
  const lineCount = wrapPdfText(
    item.text,
    {
      widthOfTextAtSize: (value: string, size: number) => value.length * size * 0.52
    } as unknown as PDFFont,
    item.fontSize,
    Math.max(1, item.width)
  ).length;
  const height = Math.max(item.fontSize * item.lineHeight * Math.max(1, lineCount), item.fontSize * 1.4);
  const color = annotationColor(item.color);
  const rect = [item.x, item.y - height + item.fontSize, item.x + Math.max(1, item.width), item.y + item.fontSize * 0.35];

  addPdfAnnotation(
    page,
    {
      Subtype: "FreeText",
      Rect: rect,
      C: color,
      DA: PDFString.of(`/${item.fontFamily === "mono" || item.fontFamily === "roboto-mono" ? "Cour" : "Helv"} ${item.fontSize} Tf ${color.join(" ")} rg`),
      Q: item.align === "center" ? 1 : item.align === "right" ? 2 : 0,
      CA: item.opacity
    },
    item.text
  );
}

function addRectangleAnnotation(
  page: ReturnType<PDFDocument["getPages"]>[number],
  item: EditPayload["rectangleEdits"][number]
): void {
  const color = annotationColor(item.color);
  addPdfAnnotation(
    page,
    {
      Subtype: "Square",
      Rect: [item.x, item.y, item.x + item.width, item.y + item.height],
      C: color,
      IC: color,
      CA: item.opacity,
      Border: [0, 0, 1]
    },
    "Shape"
  );
}

function addInkAnnotation(page: ReturnType<PDFDocument["getPages"]>[number], item: EditPayload["inkEdits"][number]): void {
  addPdfAnnotation(
    page,
    {
      Subtype: "Ink",
      Rect: [
        Math.min(...item.points.map((point) => point.x)),
        Math.min(...item.points.map((point) => point.y)),
        Math.max(...item.points.map((point) => point.x)),
        Math.max(...item.points.map((point) => point.y))
      ],
      C: annotationColor(item.color),
      InkList: [item.points.flatMap((point) => [point.x, point.y])],
      Border: [0, 0, item.thickness],
      CA: 0.95
    },
    "Ink"
  );
}

function resolveTextAnchorPosition(options: {
  pageWidth: number;
  pageHeight: number;
  textWidth: number;
  fontSize: number;
  margin: number;
  position: NonNullable<EditPayload["pageNumbers"]>["position"];
}): { x: number; y: number } {
  const { pageWidth, pageHeight, textWidth, fontSize, margin, position } = options;
  const isTop = position.startsWith("top");
  const isLeft = position.endsWith("left");
  const isRight = position.endsWith("right");

  let x = (pageWidth - textWidth) / 2;
  if (isLeft) {
    x = margin;
  } else if (isRight) {
    x = pageWidth - margin - textWidth;
  }

  const y = isTop ? pageHeight - margin - fontSize : margin;
  return { x: Math.max(0, x), y: Math.max(0, y) };
}

async function runPdfToWord(payload: ConvertPayload, reportProgress: ProgressReporter): Promise<string> {
  await reportProgress(14, "Rendering PDF pages...");
  const inputBuffer = await downloadObject(payload.fileKey);
  const renderedPages = await renderPdfPages(inputBuffer);
  await reportProgress(64, `Building Word document from ${renderedPages.length} page(s)...`);
  const docxBuffer = await createDocxFromRenderedPages(renderedPages);
  const fileName = safeNameWithExtension(payload.outputName, ".docx");
  await reportProgress(96, "Saving Word document...");
  return saveOutputFile(fileName, WORD_MIME_TYPE, docxBuffer);
}

async function runPdfToJpg(payload: ConvertPayload, reportProgress: ProgressReporter): Promise<string> {
  await reportProgress(14, "Rendering PDF pages to JPG...");
  const inputBuffer = await downloadObject(payload.fileKey);
  const renderedPages = await renderPdfPagesAsJpegs(inputBuffer);

  if (renderedPages.length === 1) {
    const fileName = safeJpgName(payload.outputName);
    await reportProgress(96, "Saving JPG image...");
    return saveOutputFile(fileName, JPEG_MIME_TYPE, renderedPages[0].imageBuffer);
  }

  const zip = new JSZip();
  const archivePrefix = stripFileExtension(payload.outputName) || "images";

  for (const page of renderedPages) {
    zip.file(`${sanitizeFileName(archivePrefix)}-page-${page.pageNumber}.jpg`, page.imageBuffer);
  }

  await reportProgress(68, `Packaging ${renderedPages.length} JPG pages...`);
  const zipBuffer = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  const zipName = safeZipName(`${archivePrefix}-images`);
  await reportProgress(96, "Saving JPG archive...");
  return saveOutputFile(zipName, "application/zip", zipBuffer);
}

async function runPdfToPowerpoint(
  payload: ConvertPayload,
  reportProgress: ProgressReporter
): Promise<string> {
  await reportProgress(14, "Rendering PDF pages...");
  const inputBuffer = await downloadObject(payload.fileKey);
  const renderedPages = await renderPdfPages(inputBuffer);
  await reportProgress(64, `Building PowerPoint deck from ${renderedPages.length} page(s)...`);
  const pptxBuffer = await createPptxFromRenderedPages(renderedPages);
  const fileName = safeNameWithExtension(payload.outputName, ".pptx");
  await reportProgress(96, "Saving PowerPoint file...");
  return saveOutputFile(fileName, POWERPOINT_MIME_TYPE, pptxBuffer);
}

async function runPdfToExcel(payload: ConvertPayload, reportProgress: ProgressReporter): Promise<string> {
  await reportProgress(14, "Rendering PDF pages...");
  const inputBuffer = await downloadObject(payload.fileKey);
  const renderedPages = await renderPdfPages(inputBuffer);
  await reportProgress(64, `Building Excel workbook from ${renderedPages.length} page(s)...`);
  const xlsxBuffer = await createXlsxFromRenderedPages(renderedPages);
  const fileName = safeNameWithExtension(payload.outputName, ".xlsx");
  await reportProgress(96, "Saving Excel workbook...");
  return saveOutputFile(fileName, EXCEL_MIME_TYPE, xlsxBuffer);
}

async function runExcelToPdf(payload: ConvertPayload, reportProgress: ProgressReporter): Promise<string> {
  await reportProgress(14, "Reading workbook...");
  const inputBuffer = await downloadObject(payload.fileKey);
  const lines = await extractXlsxTextLines(inputBuffer);
  await reportProgress(62, `Formatting ${lines.length} extracted row(s)...`);
  const pdfBuffer = await createTextPdfBuffer(lines);
  const fileName = safePdfName(payload.outputName);
  await reportProgress(96, "Saving PDF...");
  return saveOutputFile(fileName, "application/pdf", pdfBuffer);
}

async function runPowerpointToPdf(
  payload: ConvertPayload,
  reportProgress: ProgressReporter
): Promise<string> {
  await reportProgress(14, "Reading presentation...");
  const inputBuffer = await downloadObject(payload.fileKey);
  const lines = await extractPptxTextLines(inputBuffer);
  await reportProgress(62, `Formatting ${lines.length} extracted text line(s)...`);
  const pdfBuffer = await createTextPdfBuffer(lines);
  const fileName = safePdfName(payload.outputName);
  await reportProgress(96, "Saving PDF...");
  return saveOutputFile(fileName, "application/pdf", pdfBuffer);
}

async function runWordToPdf(payload: ConvertPayload, reportProgress: ProgressReporter): Promise<string> {
  await reportProgress(14, "Reading Word document...");
  const inputBuffer = await downloadObject(payload.fileKey);
  const lines = await extractDocxTextLines(inputBuffer);
  await reportProgress(62, `Formatting ${lines.length} extracted text line(s)...`);
  const pdfBuffer = await createTextPdfBuffer(lines);
  const fileName = safePdfName(payload.outputName);
  await reportProgress(96, "Saving PDF...");
  return saveOutputFile(fileName, "application/pdf", pdfBuffer);
}

type OutputImageFormat = "jpeg" | "png" | "webp" | "gif";

function imageFormatFromMetadata(format: string | undefined): OutputImageFormat {
  if (format === "jpeg" || format === "jpg") {
    return "jpeg";
  }
  if (format === "webp") {
    return "webp";
  }
  if (format === "gif") {
    return "gif";
  }
  return "png";
}

function imageExtension(format: OutputImageFormat): string {
  return format === "jpeg" ? ".jpg" : `.${format}`;
}

function imageMimeType(format: OutputImageFormat): string {
  if (format === "jpeg") {
    return JPEG_MIME_TYPE;
  }
  if (format === "webp") {
    return WEBP_MIME_TYPE;
  }
  if (format === "gif") {
    return GIF_MIME_TYPE;
  }
  return PNG_MIME_TYPE;
}

async function renderImage(image: Sharp, format: OutputImageFormat, quality = 88): Promise<Buffer> {
  if (format === "jpeg") {
    return image.flatten({ background: "#ffffff" }).jpeg({ quality, mozjpeg: true }).toBuffer();
  }
  if (format === "webp") {
    return image.webp({ quality }).toBuffer();
  }
  if (format === "gif") {
    return image.gif().toBuffer();
  }
  return image.png({ compressionLevel: 9 }).toBuffer();
}

function clampDimension(value: number, max: number): number {
  return Math.max(1, Math.min(max, Math.round(value)));
}

function positionCoordinates(
  position: string,
  imageWidth: number,
  imageHeight: number,
  overlayWidth: number,
  overlayHeight: number,
  margin: number
): { left: number; top: number } {
  const horizontal =
    position.endsWith("center") || position === "center"
      ? Math.round((imageWidth - overlayWidth) / 2)
      : position.endsWith("right")
        ? imageWidth - overlayWidth - margin
        : margin;
  const vertical =
    position.startsWith("bottom")
      ? imageHeight - overlayHeight - margin
      : position === "center"
        ? Math.round((imageHeight - overlayHeight) / 2)
        : margin;

  return {
    left: Math.max(0, horizontal),
    top: Math.max(0, vertical)
  };
}

function textOverlaySvg(input: {
  width: number;
  height: number;
  text: string;
  fontSize: number;
  color: string;
  opacity: number;
  anchor: "start" | "middle" | "end";
}): Buffer {
  const x = input.anchor === "start" ? 0 : input.anchor === "end" ? input.width : input.width / 2;
  const y = Math.round(input.height * 0.72);
  return Buffer.from(
    `<svg width="${input.width}" height="${input.height}" viewBox="0 0 ${input.width} ${input.height}" xmlns="http://www.w3.org/2000/svg">
      <text x="${x}" y="${y}" text-anchor="${input.anchor}" font-family="Arial, Helvetica, sans-serif" font-size="${input.fontSize}" font-weight="800" fill="${xmlEscape(input.color)}" fill-opacity="${input.opacity}">${xmlEscape(input.text)}</text>
    </svg>`
  );
}

function memeOverlaySvg(width: number, height: number, topText: string, bottomText: string, fontSize: number): Buffer {
  const top = xmlEscape(topText.toUpperCase());
  const bottom = xmlEscape(bottomText.toUpperCase());
  const safeFontSize = clampDimension(fontSize, Math.max(24, Math.floor(width / 4)));
  return Buffer.from(
    `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
      <style>
        .meme { font-family: Impact, Arial Black, Arial, sans-serif; font-size: ${safeFontSize}px; font-weight: 900; fill: #fff; stroke: #111; stroke-width: ${Math.max(2, Math.round(safeFontSize / 14))}px; paint-order: stroke; text-anchor: middle; }
      </style>
      ${top ? `<text class="meme" x="${width / 2}" y="${safeFontSize + 18}">${top}</text>` : ""}
      ${bottom ? `<text class="meme" x="${width / 2}" y="${height - 24}">${bottom}</text>` : ""}
    </svg>`
  );
}

async function runImageTool(payload: ImageToolPayload, reportProgress: ProgressReporter): Promise<string> {
  const inputBuffer = await downloadObject(payload.fileKey);
  const metadataProbe = sharp(inputBuffer, { animated: payload.operation === "compress" });
  const metadata = await metadataProbe.metadata();
  const inputFormat = imageFormatFromMetadata(metadata.format);
  const parsedOptions = ImageToolOptionsSchema.parse({
    operation: payload.operation,
    ...payload.options
  });
  let image = sharp(inputBuffer, { animated: payload.operation === "compress" });
  let outputFormat = inputFormat;
  let quality = "quality" in parsedOptions ? parsedOptions.quality : 88;

  await reportProgress(22, "Reading image...");

  if (parsedOptions.operation === "compress") {
    outputFormat = inputFormat;
    quality = parsedOptions.quality;
    await reportProgress(48, "Compressing image...");
  } else if (parsedOptions.operation === "resize") {
    const width = metadata.width ?? 0;
    const height = metadata.height ?? 0;
    if (parsedOptions.mode === "percent") {
      if (!width || !height || !parsedOptions.percent) {
        throw new Error("Percent resize requires a readable image size.");
      }
      image = image.resize({
        width: clampDimension(width * (parsedOptions.percent / 100), 12000),
        height: clampDimension(height * (parsedOptions.percent / 100), 12000)
      });
    } else {
      image = image.resize({
        width: parsedOptions.width,
        height: parsedOptions.height,
        fit: "inside",
        withoutEnlargement: false
      });
    }
    await reportProgress(52, "Resizing image...");
  } else if (parsedOptions.operation === "crop") {
    const width = metadata.width ?? 0;
    const height = metadata.height ?? 0;
    if (
      !width ||
      !height ||
      parsedOptions.left + parsedOptions.width > width ||
      parsedOptions.top + parsedOptions.height > height
    ) {
      throw new Error("Crop bounds must fit inside the source image.");
    }
    image = image.extract({
      left: parsedOptions.left,
      top: parsedOptions.top,
      width: parsedOptions.width,
      height: parsedOptions.height
    });
    await reportProgress(52, "Cropping image...");
  } else if (parsedOptions.operation === "rotate") {
    image = image.rotate(parsedOptions.degrees);
    await reportProgress(52, "Rotating image...");
  } else if (parsedOptions.operation === "convert_to_jpg") {
    outputFormat = "jpeg";
    quality = parsedOptions.quality;
    await reportProgress(52, "Converting image to JPG...");
  } else if (parsedOptions.operation === "convert_from_jpg") {
    outputFormat = parsedOptions.format;
    quality = parsedOptions.quality;
    await reportProgress(52, `Converting JPG to ${parsedOptions.format.toUpperCase()}...`);
  } else if (parsedOptions.operation === "watermark") {
    const width = metadata.width ?? 0;
    const height = metadata.height ?? 0;
    if (!width || !height) {
      throw new Error("Watermark requires a readable image size.");
    }
    const overlayWidth = Math.max(
      1,
      Math.min(Math.max(1, width - 24), Math.max(120, parsedOptions.text.length * parsedOptions.fontSize))
    );
    const overlayHeight = Math.max(40, Math.round(parsedOptions.fontSize * 1.4));
    const margin = Math.max(12, Math.round(Math.min(width, height) * 0.04));
    const anchor = parsedOptions.position.endsWith("right")
      ? "end"
      : parsedOptions.position.endsWith("center") || parsedOptions.position === "center"
        ? "middle"
        : "start";
    const position = positionCoordinates(
      parsedOptions.position,
      width,
      height,
      overlayWidth,
      overlayHeight,
      margin
    );
    image = image.composite([
      {
        input: textOverlaySvg({
          width: overlayWidth,
          height: overlayHeight,
          text: parsedOptions.text,
          fontSize: parsedOptions.fontSize,
          color: parsedOptions.color,
          opacity: parsedOptions.opacity,
          anchor
        }),
        ...position
      }
    ]);
    await reportProgress(58, "Applying text watermark...");
  } else if (parsedOptions.operation === "meme") {
    const width = metadata.width ?? 0;
    const height = metadata.height ?? 0;
    if (!width || !height) {
      throw new Error("Meme generator requires a readable image size.");
    }
    image = image.composite([
      {
        input: memeOverlaySvg(width, height, parsedOptions.topText, parsedOptions.bottomText, parsedOptions.fontSize),
        left: 0,
        top: 0
      }
    ]);
    await reportProgress(58, "Adding meme text...");
  }

  await reportProgress(84, "Encoding output image...");
  const encodedBuffer = await renderImage(image, outputFormat, quality);
  const outputBuffer =
    parsedOptions.operation === "compress" && outputFormat === inputFormat && encodedBuffer.byteLength > inputBuffer.byteLength
      ? inputBuffer
      : encodedBuffer;
  const fileName = safeImageName(payload.outputName, imageExtension(outputFormat));
  await reportProgress(96, "Saving image output...");
  return saveOutputFile(fileName, imageMimeType(outputFormat), outputBuffer);
}

async function runEdit(payload: EditPayload, reportProgress: ProgressReporter): Promise<string> {
  await reportProgress(12, "Loading source PDF...");
  const inputBuffer = await downloadObject(payload.fileKey);
  const textReplacementMatches = await findTextReplacementMatches(inputBuffer, payload.textReplacementEdits);
  const replacementRedactions = textReplacementMatches.map((match) => ({
    page: match.page,
    x: Math.max(0, match.x - 1),
    y: Math.max(0, match.y - 1),
    width: match.width + 2,
    height: match.height + 2,
    color: "#ffffff"
  }));
  const destructiveRedactions = [...payload.redactionEdits, ...replacementRedactions];
  const redactedInputBuffer =
    destructiveRedactions.length > 0
      ? await applyTrueRedactions(inputBuffer, destructiveRedactions)
      : inputBuffer;
  const pdfDoc = await PDFDocument.load(redactedInputBuffer, { ignoreEncryption: true });
  const pages = pdfDoc.getPages();
  const embeddedFonts = new Map<StandardFonts, Awaited<ReturnType<typeof pdfDoc.embedFont>>>();
  const customFonts = new Map<string, PDFFont>();
  if (payload.textEdits.some((item) => item.customFont?.dataUrl)) {
    pdfDoc.registerFontkit(fontkit);
  }
  if (payload.formEdits.length > 0) {
    const form = pdfDoc.getForm();
    for (const item of payload.formEdits) {
      const field = form.getFieldMaybe(item.name);
      if (!field) {
        continue;
      }

      if (field instanceof PDFTextField && typeof item.value === "string") {
        field.setText(item.value);
      } else if (field instanceof PDFCheckBox && typeof item.value === "boolean") {
        if (item.value) {
          field.check();
        } else {
          field.uncheck();
        }
      } else if (field instanceof PDFDropdown) {
        const value = Array.isArray(item.value) ? item.value : [String(item.value)];
        field.select(value.filter(Boolean));
      } else if (field instanceof PDFOptionList) {
        const value = Array.isArray(item.value) ? item.value : [String(item.value)];
        field.select(value.filter(Boolean));
      } else if (field instanceof PDFRadioGroup && typeof item.value === "string" && item.value) {
        field.select(item.value);
      }
    }
    form.updateFieldAppearances(await pdfDoc.embedFont(StandardFonts.Helvetica));
    if (payload.outputMode === "flattened") {
      form.flatten();
    }
  }
  const totalEdits =
    payload.textEdits.length +
    payload.rectangleEdits.length +
    payload.redactionEdits.length +
    payload.textReplacementEdits.length +
    payload.imageEdits.length +
    payload.inkEdits.length +
    payload.formEdits.length +
    payload.pageRotations.length +
    (payload.pageNumbers ? 1 : 0) +
    (payload.watermark ? 1 : 0);
  let completedEdits = 0;

  const advanceEditProgress = async (message: string): Promise<void> => {
    completedEdits += 1;
    await reportProgress(
      22 + Math.floor((completedEdits / Math.max(1, totalEdits)) * 56),
      message
    );
  };

  if (payload.redactionEdits.length > 0) {
    await advanceEditProgress(`Permanently redacted ${payload.redactionEdits.length} region(s)...`);
  }

  if (payload.textReplacementEdits.length > 0) {
    await advanceEditProgress(`Matched ${textReplacementMatches.length} text replacement region(s)...`);
  }

  const pageAt = (pageNumber: number) => {
    if (pageNumber > pages.length) {
      throw new Error(`Invalid page number ${pageNumber}. PDF has ${pages.length} page(s).`);
    }
    return pages[pageNumber - 1];
  };

  const getEmbeddedFont = async (fontName: StandardFonts) => {
    let font = embeddedFonts.get(fontName);
    if (!font) {
      font = await pdfDoc.embedFont(fontName);
      embeddedFonts.set(fontName, font);
    }
    return font;
  };

  const getTextEditFont = async (item: EditPayload["textEdits"][number]): Promise<PDFFont> => {
    if (item.customFont?.dataUrl) {
      const cacheKey = createHash("sha256").update(item.customFont.dataUrl).digest("hex");
      const cached = customFonts.get(cacheKey);
      if (cached) {
        return cached;
      }

      try {
        const font = await pdfDoc.embedFont(decodeDataUrl(item.customFont.dataUrl), {
          subset: true
        });
        customFonts.set(cacheKey, font);
        return font;
      } catch {
        // Fall back to a standard PDF font if the uploaded font is malformed or unsupported.
      }
    }

    return getEmbeddedFont(resolveStandardFont(item));
  };

  if (payload.outputMode === "editable-annotations") {
    for (const item of payload.textEdits) {
      addTextEditAnnotation(pageAt(item.page), item);
      await advanceEditProgress(`Creating editable text annotation ${completedEdits + 1} of ${totalEdits}...`);
    }
  } else {
    for (const item of payload.textEdits) {
      const page = pageAt(item.page);
      const color = parseHexColor(item.color);
      const font = await getTextEditFont(item);
      const maxWidth = Math.max(1, item.width);
      const lineHeight = item.fontSize * item.lineHeight;
      const lines = wrapPdfText(item.text, font, item.fontSize, maxWidth);
      const textColor = rgb(color.red / 255, color.green / 255, color.blue / 255);

      lines.forEach((line, index) => {
        const width = font.widthOfTextAtSize(line, item.fontSize);
        const x =
          item.align === "center" ? item.x + (maxWidth - width) / 2 : item.align === "right" ? item.x + maxWidth - width : item.x;
        const y = item.y - index * lineHeight;

        page.drawText(line, {
          x,
          y,
          size: item.fontSize,
          font,
          color: textColor,
          opacity: item.opacity
        });

        if (!item.underline || !line) {
          return;
        }
        const thickness = Math.max(0.75, item.fontSize * 0.06);
        page.drawLine({
          start: { x, y: y - thickness * 2.2 },
          end: { x: x + width, y: y - thickness * 2.2 },
          thickness,
          color: textColor,
          opacity: item.opacity
        });
      });

      await advanceEditProgress(`Applying text edit ${completedEdits + 1} of ${totalEdits}...`);
    }
  }

  for (const match of textReplacementMatches) {
    const page = pageAt(match.page);
    const color = parseHexColor(match.replacement.color);
    const font = await getEmbeddedFont(StandardFonts.Helvetica);
    const size = match.replacement.fontSize ?? Math.max(6, match.height * 0.82);
    page.drawText(match.replacement.replace, {
      x: match.x,
      y: match.y + Math.max(0, (match.height - size) / 2),
      size,
      font,
      color: rgb(color.red / 255, color.green / 255, color.blue / 255),
      maxWidth: Math.max(1, match.width * 1.5)
    });
  }

  for (const item of payload.rectangleEdits) {
    const page = pageAt(item.page);
    if (payload.outputMode === "editable-annotations") {
      addRectangleAnnotation(page, item);
      await advanceEditProgress(`Creating editable shape annotation ${completedEdits + 1} of ${totalEdits}...`);
      continue;
    }

    const color = parseHexColor(item.color);
    page.drawRectangle({
      x: item.x,
      y: item.y,
      width: item.width,
      height: item.height,
      color: rgb(color.red / 255, color.green / 255, color.blue / 255),
      opacity: item.opacity
    });

    await advanceEditProgress(`Applying shape edit ${completedEdits + 1} of ${totalEdits}...`);
  }

  for (const item of payload.imageEdits) {
    const page = pageAt(item.page);
    const imageData = parseDataUrl(item.dataUrl);
    const embeddedImage = isJpegDataUrl(item.dataUrl)
      ? await pdfDoc.embedJpg(imageData)
      : await pdfDoc.embedPng(imageData);
    page.drawImage(embeddedImage, {
      x: item.x,
      y: item.y,
      width: item.width,
      height: item.height
    });

    await advanceEditProgress(`Applying image edit ${completedEdits + 1} of ${totalEdits}...`);
  }

  for (const item of payload.inkEdits) {
    const page = pageAt(item.page);
    if (payload.outputMode === "editable-annotations") {
      addInkAnnotation(page, item);
      await advanceEditProgress(`Creating editable ink annotation ${completedEdits + 1} of ${totalEdits}...`);
      continue;
    }

    const color = parseHexColor(item.color);
    for (let index = 1; index < item.points.length; index += 1) {
      const start = item.points[index - 1];
      const end = item.points[index];
      page.drawLine({
        start,
        end,
        thickness: item.thickness,
        color: rgb(color.red / 255, color.green / 255, color.blue / 255),
        opacity: 0.95
      });
    }

    await advanceEditProgress(`Applying ink annotation ${completedEdits + 1} of ${totalEdits}...`);
  }

  if (payload.watermark) {
    const font = await getEmbeddedFont(StandardFonts.HelveticaBold);
    const color = parseHexColor(payload.watermark.color);

    for (const page of pages) {
      const { width, height } = page.getSize();
      const textWidth = font.widthOfTextAtSize(payload.watermark.text, payload.watermark.fontSize);
      page.drawText(payload.watermark.text, {
        x: Math.max(0, (width - textWidth) / 2),
        y: Math.max(0, (height - payload.watermark.fontSize) / 2),
        size: payload.watermark.fontSize,
        font,
        color: rgb(color.red / 255, color.green / 255, color.blue / 255),
        opacity: payload.watermark.opacity,
        rotate: degrees(payload.watermark.rotation)
      });
    }

    await advanceEditProgress(`Applying watermark ${completedEdits + 1} of ${totalEdits}...`);
  }

  if (payload.pageNumbers) {
    const font = await getEmbeddedFont(StandardFonts.HelveticaBold);
    const color = parseHexColor(payload.pageNumbers.color);

    pages.forEach((page, index) => {
      const label = `${payload.pageNumbers?.prefix ?? ""}${payload.pageNumbers!.startAt + index}`;
      const textWidth = font.widthOfTextAtSize(label, payload.pageNumbers!.fontSize);
      const { width, height } = page.getSize();
      const point = resolveTextAnchorPosition({
        pageWidth: width,
        pageHeight: height,
        textWidth,
        fontSize: payload.pageNumbers!.fontSize,
        margin: payload.pageNumbers!.margin,
        position: payload.pageNumbers!.position
      });

      page.drawText(label, {
        x: point.x,
        y: point.y,
        size: payload.pageNumbers!.fontSize,
        font,
        color: rgb(color.red / 255, color.green / 255, color.blue / 255)
      });
    });

    await advanceEditProgress(`Adding page numbers ${completedEdits + 1} of ${totalEdits}...`);
  }

  for (const item of payload.pageRotations) {
    const page = pageAt(item.page);
    const nextAngle = (page.getRotation().angle + item.degrees) % 360;
    page.setRotation(degrees(nextAngle));
    await advanceEditProgress(`Rotating page ${item.page} (${completedEdits + 1} of ${totalEdits})...`);
  }

  await reportProgress(86, "Saving edited PDF...");
  const editedBuffer = Buffer.from(await pdfDoc.save());
  const fileName = safePdfName(payload.outputName);
  await reportProgress(96, "Saving edited file...");
  return uploadObject(
    createOutputObjectKey(fileName),
    "application/pdf",
    editedBuffer,
    fileName,
    payload.expiresAtIso ? new Date(payload.expiresAtIso) : undefined
  );
}

async function processJob(job: Job): Promise<void> {
  const { name, data } = job;

  const runTask = async <TPayload>(
    taskId: string,
    initialMessage: string,
    task: (reportProgress: ProgressReporter) => Promise<string>
  ): Promise<void> => {
    await markProcessing(taskId, initialMessage);
    const reportProgress: ProgressReporter = (percent, message) =>
      updateTaskProgress(taskId, percent, message);
    const outputFileId = await task(reportProgress);
    await markCompleted(taskId, outputFileId);
  };

  if (name === "merge") {
    const payload = MergePayloadSchema.parse(data);
    await runTask(payload.taskId, "Preparing merge...", (reportProgress) =>
      runMerge(payload, reportProgress)
    );
    return;
  }

  if (name === "jpg-to-pdf") {
    const payload = JpgToPdfPayloadSchema.parse(data);
    await runTask(payload.taskId, "Preparing JPG to PDF conversion...", (reportProgress) =>
      runJpgToPdf(payload, reportProgress)
    );
    return;
  }

  if (name === "split") {
    const payload = SplitPayloadSchema.parse(data);
    await runTask(payload.taskId, "Preparing split...", (reportProgress) =>
      runSplit(payload, reportProgress)
    );
    return;
  }

  if (name === "remove-pages") {
    const payload = RemovePagesPayloadSchema.parse(data);
    await runTask(payload.taskId, "Preparing page removal...", (reportProgress) =>
      runRemovePages(payload, reportProgress)
    );
    return;
  }

  if (name === "extract-pages") {
    const payload = ExtractPagesPayloadSchema.parse(data);
    await runTask(payload.taskId, "Preparing page extraction...", (reportProgress) =>
      runExtractPages(payload, reportProgress)
    );
    return;
  }

  if (name === "organize-pdf") {
    const payload = OrganizePdfPayloadSchema.parse(data);
    await runTask(payload.taskId, "Preparing page organization...", (reportProgress) =>
      runOrganizePdf(payload, reportProgress)
    );
    return;
  }

  if (name === "sign") {
    const payload = SignPayloadSchema.parse(data);
    await runTask(payload.taskId, "Preparing signature...", (reportProgress) =>
      runSign(payload, reportProgress)
    );
    return;
  }

  if (name === "signature-request") {
    const payload = SignatureRequestFinalizePayloadSchema.parse(data);
    await runTask(payload.taskId, "Finalizing signed workflow...", (reportProgress) =>
      runSignatureRequestFinalize(payload, reportProgress)
    );
    return;
  }

  if (name === "compress") {
    const payload = CompressPayloadSchema.parse(data);
    await runTask(payload.taskId, "Preparing compression...", (reportProgress) =>
      runCompress(payload, reportProgress)
    );
    return;
  }

  if (name === "protect") {
    const payload = ProtectPayloadSchema.parse(data);
    await runTask(payload.taskId, "Preparing protection...", (reportProgress) =>
      runProtect(payload, reportProgress)
    );
    return;
  }

  if (name === "unlock") {
    const payload = UnlockPayloadSchema.parse(data);
    await runTask(payload.taskId, "Preparing unlock...", (reportProgress) =>
      runUnlock(payload, reportProgress)
    );
    return;
  }

  if (name === "pdf-to-word") {
    const payload = ConvertPayloadSchema.parse(data);
    await runTask(payload.taskId, "Preparing Word conversion...", (reportProgress) =>
      runPdfToWord(payload, reportProgress)
    );
    return;
  }

  if (name === "pdf-to-jpg") {
    const payload = ConvertPayloadSchema.parse(data);
    await runTask(payload.taskId, "Preparing JPG conversion...", (reportProgress) =>
      runPdfToJpg(payload, reportProgress)
    );
    return;
  }

  if (name === "pdf-to-powerpoint") {
    const payload = ConvertPayloadSchema.parse(data);
    await runTask(payload.taskId, "Preparing PowerPoint conversion...", (reportProgress) =>
      runPdfToPowerpoint(payload, reportProgress)
    );
    return;
  }

  if (name === "pdf-to-excel") {
    const payload = ConvertPayloadSchema.parse(data);
    await runTask(payload.taskId, "Preparing Excel conversion...", (reportProgress) =>
      runPdfToExcel(payload, reportProgress)
    );
    return;
  }

  if (name === "word-to-pdf") {
    const payload = ConvertPayloadSchema.parse(data);
    await runTask(payload.taskId, "Preparing PDF conversion...", (reportProgress) =>
      runWordToPdf(payload, reportProgress)
    );
    return;
  }

  if (name === "excel-to-pdf") {
    const payload = ConvertPayloadSchema.parse(data);
    await runTask(payload.taskId, "Preparing PDF conversion...", (reportProgress) =>
      runExcelToPdf(payload, reportProgress)
    );
    return;
  }

  if (name === "powerpoint-to-pdf") {
    const payload = ConvertPayloadSchema.parse(data);
    await runTask(payload.taskId, "Preparing PDF conversion...", (reportProgress) =>
      runPowerpointToPdf(payload, reportProgress)
    );
    return;
  }

  if (name === "edit") {
    const payload = EditPayloadSchema.parse(data);
    await runTask(payload.taskId, "Preparing editor changes...", (reportProgress) =>
      runEdit(payload, reportProgress)
    );
    return;
  }

  if (name === "image-tool") {
    const payload = ImageToolPayloadSchema.parse(data);
    await runTask(payload.taskId, "Preparing image tool...", (reportProgress) =>
      runImageTool(payload, reportProgress)
    );
    return;
  }

  throw new Error(`Unsupported job name: ${name}`);
}

async function bootstrap(): Promise<void> {
  await retry("prisma-connect", () => prisma.$connect(), STARTUP_RETRY_ATTEMPTS, STARTUP_RETRY_DELAY_MS);
  await retry("ensure-storage-dir", () => ensureStorageDir(), STARTUP_RETRY_ATTEMPTS, STARTUP_RETRY_DELAY_MS);

  const worker = new Worker(
    queueName,
    async (job) => {
      try {
        await processJob(job);
      } catch (error) {
        const taskId = (job.data as { taskId?: string }).taskId;
        if (taskId) {
          await markFailed(taskId, error);
        }
        throw error;
      }
    },
    {
      connection: redisConnection,
      concurrency: env.WORKER_CONCURRENCY
    }
  );

  worker.on("ready", () => {
    console.log("PDF worker is ready");
  });

  worker.on("failed", (job, error) => {
    console.error("Task failed", {
      jobId: job?.id,
      jobName: job?.name,
      error: error.message
    });
  });

  const shutdown = async (): Promise<void> => {
    await worker.close();
    await prisma.$disconnect();
    process.exit(0);
  };

  process.on("SIGINT", () => {
    void shutdown();
  });

  process.on("SIGTERM", () => {
    void shutdown();
  });
}

void bootstrap();
