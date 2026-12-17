/**
 * The attachments a post hangs under itself: files, links, PRs and code.
 * Presentational leaves — each takes an attachment and renders it;
 * none of them reads the feed beyond the three fields `AttachmentCtx`
 * names. Split out of chat-entries.tsx, which composes them into posts.
 */
import { type ReactNode } from "react";
import { Link } from "react-router-dom";
import {
  CHAT_GALLERY_MAX_TILES,
  layoutAttachments,
  isPreviewId,
  isPullRequestUrl,
  previewOpenUrl,
  type Block,
  type ChatAttachment,
  type ChatFileAttachment,
} from "@dispatch/shared";
import {
  ArrowUpRight,
  ExternalLink,
  FileText,
  GitPullRequest,
} from "lucide-react";

import { PreviewLink } from "../live-preview/preview-link";
import type { FeedContext } from "@/components/app/chat/chat-entries";
import { FeedImage } from "@/components/app/chat/feed-image";
import { stripTimestamp } from "@/components/app/file-utils";
import { formatBytes } from "@/components/app/service-resources-format";
import {
  BlockBody,
  BlockHeader,
  BlockShell,
} from "@/components/ui/block-shell";
import { Markdown } from "@/components/ui/markdown";
import { RowButton } from "@/components/ui/row-button";
import { imageVariantSrcSet } from "@/lib/image-variants";
import { cn } from "@/lib/utils";

/** What the attachment views read off the feed they are rendered in. */
type AttachmentCtx = Pick<FeedContext, "agentId" | "agentName" | "onOpenFile">;

/** The URL a file is served from. */
export function fileUrl(agentId: string, fileName: string): string {
  return `/api/v1/agents/${agentId}/files/${encodeURIComponent(fileName)}`;
}

/**
 * The agent whose files directory holds a post's file. Attachments carry
 * it; ones written before they did fall back to what the post implies —
 * an agent posts its own files, a person's post holds the files of the
 * agent it was sent to.
 */
export function fileOwnerOf(
  attachment: Extract<ChatAttachment, { type: "file" }>,
  block: Pick<Block, "author" | "toAgentId">,
  pageAgentId: string
): string {
  if (attachment.ownerAgentId) return attachment.ownerAgentId;
  if (block.author.kind === "agent") return block.author.agentId;
  return block.toAgentId ?? pageAgentId;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

/**
 * A card under a post: what the post hands over, boxed so it reads as a
 * thing (a file, a pull request, a link) and not as more of the text.
 */
export function AttachmentBlock({
  children,
  className,
  ...rest
}: {
  children: ReactNode;
  className?: string;
  [dataAttr: `data-${string}`]: string | undefined;
}): JSX.Element {
  return (
    <BlockShell padded={false} className={cn("w-fit", className)} {...rest}>
      {children}
    </BlockShell>
  );
}

/** The squared tile at the left of a card: an icon, or a file's extension. */
function Tile({ children }: { children: ReactNode }): JSX.Element {
  return (
    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-border-subtle bg-background text-foreground/soft">
      {children}
    </span>
  );
}

const CARD_ROW =
  "min-w-0 max-w-md gap-3 rounded-none p-2 pr-3 sm:min-w-[14rem]";

const LINK_ROW =
  "group/link flex w-full min-w-0 items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-surface-hover focus-ring-inset max-md:min-h-11 pointer-coarse:min-h-11";

/**
 * "#12 · example/demo" for a pull or merge request URL: the number first, so the card says which
 * one it is. Null for anything else.
 */
export function pullRequestReference(url: string): string | null {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return null;
  }
  const match = /^\/(.+?)\/(?:-\/)?(?:pull|merge_requests)\/(\d+)(?:\/|$)/.exec(
    path
  );
  return match ? `#${match[2]} · ${match[1]}` : null;
}

export function LinkAttachment({
  href,
  title,
  icon,
  testId,
  resourceKind,
  previewAgentId,
  previewId,
  previewStatus,
  fullWidth = false,
}: {
  previewAgentId?: string;
  /** Managed previews only; without one a URL is a plain link. */
  previewId?: string;
  previewStatus?: "open" | "closed";
  resourceKind?: "pr" | "preview";
  /** Sidebar cards fill their column at every breakpoint. */
  fullWidth?: boolean;
  href: string;
  title: string | undefined;
  icon?: JSX.Element;
  testId: string;
}): JSX.Element {
  const cardClass = cn(
    "w-full md:w-fit md:max-w-xs",
    fullWidth && "md:w-full md:max-w-none"
  );
  if (resourceKind === "preview" && isPreviewId(previewId)) {
    return (
      <PreviewLink
        agentId={previewAgentId}
        previewId={previewId}
        openUrl={href}
        title={title}
        status={previewStatus}
        testId={testId}
        placement={fullWidth ? "resources" : "chat"}
      />
    );
  }
  const host = hostOf(href);
  const reference =
    resourceKind === "pr" || isPullRequestUrl(href)
      ? pullRequestReference(href)
      : null;
  const inApp = href.startsWith("/") && !href.startsWith("//");
  const accessibleLabel =
    resourceKind === "pr" ? `PR ${title ?? href}` : undefined;
  const content = (
    <>
      <span
        className="inline-flex shrink-0 items-center gap-1 text-primary"
        aria-hidden="true"
      >
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-body-sm font-medium leading-4 text-foreground">
          {title ?? href}
        </span>
        <span className="block truncate text-label-xs leading-3 text-muted-foreground">
          {inApp
            ? "Opens in Dispatch"
            : (reference ?? (title && host ? host : "Opens in a new tab"))}
        </span>
      </span>
      <ArrowUpRight
        className="h-3 w-3 shrink-0 text-muted-foreground transition-colors group-hover/link:text-foreground"
        aria-hidden="true"
      />
    </>
  );
  return (
    <AttachmentBlock data-testid={testId} className={cardClass}>
      {inApp ? (
        <Link
          to={href}
          className={LINK_ROW}
          title={href}
          aria-label={accessibleLabel}
        >
          {content}
        </Link>
      ) : (
        <a
          href={href}
          target="_blank"
          rel="noreferrer"
          className={LINK_ROW}
          title={href}
          aria-label={accessibleLabel}
        >
          {content}
        </a>
      )}
    </AttachmentBlock>
  );
}

/** "md", "pdf": short enough to be the tile itself; longer ones get the icon. */
function extensionOf(fileName: string): string | null {
  const match = /\.([a-z0-9]{1,4})$/i.exec(fileName);
  return match ? match[1]!.toLowerCase() : null;
}

const FEED_IMAGE_MAX_HEIGHT_PX = 224;
/** The image button's `max-w-xs`. */
const FEED_IMAGE_MAX_WIDTH_PX = 320;

/** CSS width the feed lays an image out at; see `feedImageBoxStyle`. */
export function feedImageBoxWidth(width?: number, height?: number): number {
  if (!width || !height) return FEED_IMAGE_MAX_WIDTH_PX;
  return Math.ceil(
    Math.min(
      width,
      FEED_IMAGE_MAX_HEIGHT_PX * (width / height),
      FEED_IMAGE_MAX_WIDTH_PX
    )
  );
}

/**
 * Gallery tiles are square and `object-cover`, so a landscape image is drawn
 * wider than its tile by its aspect ratio. 160px tiles from `sm` up; two
 * columns of the feed below that. Files with no stored size (anything with
 * EXIF, which includes every macOS screenshot) are assumed to be a 16:9
 * screenshot, so the tile isn't soft; a portrait one just over-fetches a step.
 */
export function galleryTileSizes(width?: number, height?: number): string {
  const spread = width && height ? Math.max(1, width / height) : 16 / 9;
  return `(min-width: 640px) ${Math.ceil(160 * spread)}px, calc(50vw * ${spread.toFixed(3)})`;
}

export function FileAttachment({
  attachment,
  ownerAgentId,
  url: contentUrl,
  ctx,
}: {
  attachment: ChatFileAttachment;
  ownerAgentId: string;
  ctx: AttachmentCtx;
  url?: string;
}): JSX.Element {
  const url = contentUrl ?? fileUrl(ownerAgentId, attachment.fileName);
  const open = () => {
    if (attachment.media === "image") {
      ctx.onOpenFile(attachment.fileId, undefined, {
        captions: [attachment.caption ?? ""],
        index: 0,
      });
    } else {
      ctx.onOpenFile(attachment.fileId);
    }
  };
  if (attachment.media === "image") {
    return (
      <AttachmentBlock data-testid="chat-attachment-image">
        <RowButton
          onClick={open}
          className="block max-w-xs rounded-none"
          title={attachment.fileName}
        >
          <span className="block border-b border-border-subtle bg-background/veil">
            <FeedImage
              src={url}
              // Copies come from the agent files route; a caller-supplied URL
              // (task attachments) serves originals only.
              srcSet={
                contentUrl
                  ? undefined
                  : imageVariantSrcSet(url, attachment.width)
              }
              sizes={`${feedImageBoxWidth(attachment.width, attachment.height)}px`}
              alt={attachment.caption || attachment.fileName}
              width={attachment.width}
              height={attachment.height}
              maxHeightPx={FEED_IMAGE_MAX_HEIGHT_PX}
            />
          </span>
          <span className="flex items-center gap-2 px-2 py-1.5 text-label-sm text-muted-foreground">
            <span className="min-w-0 truncate">{attachment.fileName}</span>
            <span className="ml-auto shrink-0">
              {formatBytes(attachment.sizeBytes)}
            </span>
          </span>
        </RowButton>
        {attachment.caption ? (
          <p
            data-testid="chat-attachment-caption"
            className="max-w-xs whitespace-pre-wrap break-words border-t border-border-subtle px-2 py-1.5 text-body-sm text-muted-foreground"
          >
            {attachment.caption}
          </p>
        ) : null}
      </AttachmentBlock>
    );
  }
  const extension = extensionOf(attachment.fileName);
  return (
    <AttachmentBlock data-testid="chat-attachment-file">
      <RowButton
        onClick={open}
        className={CARD_ROW}
        title={attachment.fileName}
      >
        <Tile>
          {extension ? (
            <span className="font-mono text-label-xs font-semibold uppercase leading-none">
              {extension}
            </span>
          ) : (
            <FileText className="h-4 w-4" aria-hidden="true" />
          )}
        </Tile>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-body-md font-medium text-foreground">
            {attachment.fileName}
          </span>
          <span className="block text-label-sm text-muted-foreground">
            {formatBytes(attachment.sizeBytes)}
          </span>
        </span>
      </RowButton>
    </AttachmentBlock>
  );
}

function CodeAttachment({
  attachment,
}: {
  attachment: Extract<ChatAttachment, { type: "code" }>;
}): JSX.Element {
  const fence = "```";
  const source = `${fence}${attachment.language ?? ""}\n${attachment.code}\n${fence}`;
  return (
    <AttachmentBlock className="w-full" data-testid="chat-attachment-code">
      {attachment.path ? (
        <BlockHeader className="border-b border-border-subtle px-3 py-1.5">
          <span
            className="min-w-0 truncate font-mono text-label-sm text-muted-foreground"
            title={attachment.path}
          >
            {attachment.path}
          </span>
        </BlockHeader>
      ) : null}
      <BlockBody className="p-1.5 [&_pre]:my-0">
        <Markdown density="compact">{source}</Markdown>
      </BlockBody>
    </AttachmentBlock>
  );
}

function AttachmentView({
  attachment,
  block,
  ctx,
}: {
  attachment: ChatAttachment;
  block: AttachmentBlockOf;
  ctx: AttachmentCtx;
}): JSX.Element {
  switch (attachment.type) {
    case "file":
      return (
        <FileAttachment
          attachment={attachment}
          ownerAgentId={fileOwnerOf(attachment, block, ctx.agentId)}
          ctx={ctx}
        />
      );
    case "link":
      return (
        <LinkAttachment
          href={attachment.url}
          title={attachment.title}
          icon={
            isPullRequestUrl(attachment.url) ? (
              <GitPullRequest className="h-3.5 w-3.5" />
            ) : (
              <ExternalLink className="h-3.5 w-3.5" />
            )
          }
          resourceKind={isPullRequestUrl(attachment.url) ? "pr" : undefined}
          testId="chat-attachment-link"
        />
      );
    case "pr":
      return (
        <LinkAttachment
          href={attachment.url}
          title={attachment.title}
          icon={<GitPullRequest className="h-3.5 w-3.5" />}
          resourceKind="pr"
          testId="chat-attachment-pr"
        />
      );
    case "preview": {
      // Stored rows are normalized by the server; a URL-only preview that
      // still reaches here is only ever a plain link.
      if (!isPreviewId(attachment.previewId)) {
        const legacy = attachment as { url?: unknown; title?: unknown };
        const url = typeof legacy.url === "string" ? legacy.url : "";
        return (
          <LinkAttachment
            href={url}
            title={typeof legacy.title === "string" ? legacy.title : undefined}
            icon={<ExternalLink className="h-3.5 w-3.5" />}
            testId="chat-attachment-link"
          />
        );
      }
      return (
        <LinkAttachment
          href={attachment.openUrl || previewOpenUrl(attachment.previewId)}
          title={attachment.title}
          resourceKind="preview"
          previewId={attachment.previewId}
          previewStatus={attachment.status}
          previewAgentId={
            block.author.kind === "agent" ? block.author.agentId : undefined
          }
          testId="chat-attachment-preview"
        />
      );
    }
    case "code":
      return <CodeAttachment attachment={attachment} />;
  }
}

/**
 * A post's images, laid out by `layoutAttachments`, as square tiles cropped to fill: a 2-column grid that
 * spans a phone's width, a wrapping row of fixed tiles on anything wider.
 * Every tile's size is set by the layout alone, so the gallery reserves its
 * full height before a single image loads. The file's name and size move to
 * the tile's tooltip and label; the lightbox shows the whole picture.
 */
function ImageGallery({
  images,
  block,
  ctx,
}: {
  images: ChatFileAttachment[];
  block: AttachmentBlockOf;
  ctx: AttachmentCtx;
}): JSX.Element {
  const overflow =
    images.length > CHAT_GALLERY_MAX_TILES
      ? images.length - (CHAT_GALLERY_MAX_TILES - 1)
      : 0;
  const shown = overflow ? images.slice(0, CHAT_GALLERY_MAX_TILES) : images;
  // Prev/next in the lightbox walk this post's images, so "+N" leads on to
  // the ones it stands for.
  const order = images.map((image) => image.fileId);
  const captions = images.map((image) => image.caption ?? "");
  return (
    <div
      className="grid w-full max-w-md grid-cols-2 gap-1.5 sm:flex sm:max-w-none sm:flex-wrap"
      data-testid="chat-attachment-gallery"
    >
      {shown.map((attachment, index) => {
        const more = overflow > 0 && index === shown.length - 1 ? overflow : 0;
        const tileUrl = fileUrl(
          fileOwnerOf(attachment, block, ctx.agentId),
          attachment.fileName
        );
        const label =
          attachment.caption ||
          `${stripTimestamp(attachment.fileName)} (${formatBytes(attachment.sizeBytes)})`;
        return (
          <figure
            key={`${attachment.fileId}-${index}`}
            className="min-w-0 sm:w-40"
          >
            <BlockShell padded={false}>
              <RowButton
                onClick={() =>
                  ctx.onOpenFile(attachment.fileId, order, { captions, index })
                }
                className="relative block aspect-square overflow-hidden rounded-none transition-opacity hover:opacity-90"
                title={label}
                aria-label={more ? `${label}, and ${more - 1} more` : label}
                data-testid="chat-attachment-gallery-tile"
              >
                <img
                  src={tileUrl}
                  srcSet={imageVariantSrcSet(tileUrl, attachment.width)}
                  sizes={galleryTileSizes(attachment.width, attachment.height)}
                  // The button's label names the tile; the image adds nothing.
                  alt=""
                  // From the top: a tall screenshot keeps the header that
                  // identifies the screen.
                  className="h-full w-full object-cover object-top"
                  loading="lazy"
                />
                {more ? (
                  <span className="absolute inset-0 flex items-center justify-center bg-scrim text-heading-lg text-media-foreground">
                    +{more}
                  </span>
                ) : null}
              </RowButton>
            </BlockShell>
            {attachment.caption ? (
              <figcaption
                data-testid="chat-attachment-caption"
                className="whitespace-pre-wrap break-words px-1 py-1.5 text-body-sm text-muted-foreground"
              >
                {attachment.caption}
              </figcaption>
            ) : null}
          </figure>
        );
      })}
    </div>
  );
}

/** What the list reads off the post its attachments hang under. */
type AttachmentBlockOf = Pick<Block, "author" | "toAgentId" | "attachments">;

export function AttachmentList({
  block,
  ctx,
}: {
  block: AttachmentBlockOf;
  ctx: AttachmentCtx;
}): JSX.Element | null {
  if (block.attachments.length === 0) return null;
  return (
    // clear-both: start below the post's floated actions, so attachments get
    // the column's full width rather than whatever the float leaves beside it
    // (on a phone that made one post's gallery narrower than the next).
    <div
      className="clear-both mt-2 flex flex-wrap items-start gap-2"
      data-testid="chat-attachment-list"
    >
      {layoutAttachments(block.attachments).map((group, index) => {
        if (
          group.kind === "single" &&
          (group.attachment.type === "link" ||
            group.attachment.type === "pr" ||
            group.attachment.type === "preview")
        ) {
          return (
            <AttachmentView
              key={index}
              attachment={group.attachment}
              block={block}
              ctx={ctx}
            />
          );
        }
        // Media, files and code retain their own layout on a separate row;
        // only adjacent URL cards pack together, preserving attachment order.
        return (
          <div key={index} className="w-full min-w-0">
            {group.kind === "gallery" ? (
              <ImageGallery images={group.images} block={block} ctx={ctx} />
            ) : (
              <AttachmentView
                attachment={group.attachment}
                block={block}
                ctx={ctx}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}
