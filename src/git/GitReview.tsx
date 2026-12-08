import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Columns2,
  FileDiff,
  FileText,
  GitBranch,
  List,
  RefreshCw,
} from "lucide-react";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { request } from "../core/bridge";
import { FileIcon } from "../icons/FileIcon";
import { DiffContent } from "./DiffContent";
import {
  changeKey,
  parsePatch,
  type GitChange,
  type GitPatch,
  type GitSummary,
  type Scope,
} from "./patch";
import "./gitReview.css";

export interface GitReviewTarget {
  hostId: string;
  path: string;
  scope: Scope;
  base?: string;
  file?: string;
}

const groups = [
  ["staged", "Staged"],
  ["unstaged", "Unstaged"],
  ["untracked", "Untracked"],
  ["branch", "Branch changes"],
] as const;
const statuses: Record<string, string> = {
  A: "Added",
  M: "Modified",
  D: "Deleted",
  R: "Renamed",
  C: "Copied",
  U: "Conflict",
  T: "Type changed",
};
const comparisons: Record<GitChange["scope"], [string, string]> = {
  staged: ["HEAD", "Index"],
  unstaged: ["Index", "Working tree"],
  untracked: ["New file", "Working tree"],
  branch: ["Merge base", "HEAD"],
};
const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export default function GitReview({
  target,
  clientId,
  onBack,
  onOpen,
  onUpgrade,
}: {
  target: GitReviewTarget;
  clientId: string;
  onBack: () => void;
  onOpen: (file: string) => void;
  onUpgrade: () => void;
}) {
  const [summary, setSummary] = useState<GitSummary>();
  const [selectedKey, setSelectedKey] = useState<string>();
  const [listError, setListError] = useState<{
    message: string;
    code?: string;
  }>();
  const [staleSelection, setStaleSelection] = useState(false);
  const [fileError, setFileError] = useState("");
  const [patch, setPatch] = useState<GitPatch>();
  const [updating, setUpdating] = useState(false);
  const [generation, setGeneration] = useState(0);
  const [split, setSplit] = useState(
    () =>
      (localStorage.getItem("islet.gitDiffLayout") ||
        (innerWidth < 960 ? "inline" : "split")) === "split",
  );
  const [hunkIndex, setHunkIndex] = useState(-1);
  const list = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const activeKey = useRef<string | undefined>(undefined);
  const entries = useMemo(
    () =>
      groups.flatMap(
        ([group]) =>
          summary?.entries.filter((entry) => entry.scope === group) || [],
      ),
    [summary],
  );
  const choice = entries.find((entry) => changeKey(entry) === selectedKey);
  const parsed = useMemo(
    () => (patch?.kind === "patch" ? parsePatch(patch.patch) : undefined),
    [patch],
  );
  const hunkCount = parsed?.hunks.length || 0;
  const repository = summary?.repository || target.path;
  const repoName = repository.split("/").filter(Boolean).at(-1) || repository;

  useEffect(() => {
    let current = true;
    setUpdating(true);
    setListError(undefined);
    void request<GitSummary>("git.changes", {
      hostId: target.hostId,
      path: target.path,
      clientId,
      scope: target.scope === "branch" ? "branch" : "all",
      base: target.base,
    })
      .then((result) => {
        if (!current) return;
        const currentChange = result.entries.find(
          (entry) => changeKey(entry) === activeKey.current,
        );
        const selectedFile = result.entries.find(
          (entry) =>
            entry.path === target.file &&
            (target.scope === "all" || entry.scope === target.scope),
        );
        const fallback = groups.flatMap(([group]) =>
          result.entries.filter((entry) => entry.scope === group),
        );
        const next =
          currentChange ||
          selectedFile ||
          fallback.find((entry) => entry.scope === target.scope) ||
          fallback[0];
        if (!activeKey.current)
          setStaleSelection(Boolean(target.file && !selectedFile));
        const key = next && changeKey(next);
        activeKey.current = key;
        setSelectedKey(key);
        setSummary(result);
      })
      .catch((error) => {
        if (current)
          setListError({ message: message(error), code: error?.code });
      })
      .finally(() => {
        if (current) setUpdating(false);
      });
    return () => {
      current = false;
    };
  }, [target, clientId, generation]);

  useEffect(() => {
    let current = true;
    setPatch(undefined);
    setFileError("");
    setHunkIndex(-1);
    viewport.current?.scrollTo(0, 0);
    if (choice && summary)
      void request<GitPatch>("git.diff", {
        hostId: target.hostId,
        path: summary.repository,
        clientId,
        base: target.base,
        scope: choice.scope,
        file: choice.path,
        previousPath: choice.previousPath,
        status: choice.status,
      })
        .then((result) => {
          if (current) setPatch(result);
        })
        .catch((error) => {
          if (current) setFileError(message(error));
        });
    return () => {
      current = false;
    };
  }, [choice, summary, clientId, target]);

  function select(change: GitChange) {
    const key = changeKey(change);
    activeKey.current = key;
    setSelectedKey(key);
    setStaleSelection(false);
  }
  function navigateFiles(event: KeyboardEvent<HTMLDivElement>) {
    const index = entries.findIndex((entry) => entry === choice);
    const nextIndex = {
      ArrowDown: Math.min(index + 1, entries.length - 1),
      ArrowUp: Math.max(index - 1, 0),
      Home: 0,
      End: entries.length - 1,
    }[event.key];
    if (nextIndex === undefined || !entries[nextIndex]) return;
    event.preventDefault();
    select(entries[nextIndex]);
    list.current
      ?.querySelectorAll<HTMLButtonElement>(".git-file")
      [nextIndex]?.focus();
  }
  function jumpToHunk(direction: number) {
    const next = Math.max(0, Math.min(hunkCount - 1, hunkIndex + direction));
    setHunkIndex(next);
    viewport.current
      ?.querySelectorAll<HTMLElement>(".git-hunk")
      [next]?.scrollIntoView({ block: "start" });
  }
  function chooseLayout(next: boolean) {
    setSplit(next);
    localStorage.setItem("islet.gitDiffLayout", next ? "split" : "inline");
  }
  const [before, after] =
    choice?.status === "U"
      ? ["Ours", "Working tree"]
      : choice
        ? comparisons[choice.scope]
        : ["", ""];

  return (
    <>
      <header className="titlebar git-titlebar" data-tauri-drag-region>
        <button
          className="icon"
          aria-label="Back to editor"
          title="Back to editor"
          onClick={onBack}
        >
          <ArrowLeft size={17} />
        </button>
        <strong title={repository}>{repoName}</strong>
        {summary && (
          <span
            className="git-branch"
            title={summary.branch || "Detached HEAD"}
          >
            <GitBranch size={14} /> {summary.branch || "Detached HEAD"}
          </span>
        )}
        <div className="titlebar-spacer" data-tauri-drag-region />
        {target.hostId !== "local" && (
          <span className="git-host">{target.hostId}</span>
        )}
        <button
          className="icon"
          aria-label="Refresh Git changes"
          title="Refresh Git changes"
          disabled={updating}
          onClick={() => setGeneration((n) => n + 1)}
        >
          <RefreshCw size={16} />
        </button>
      </header>
      <main className="git-review">
        <aside className="git-files">
          <header className="git-files-heading">
            <h1>Git changes</h1>
            {summary && (
              <span aria-label={`${entries.length} changed files`}>
                {entries.length}
              </span>
            )}
          </header>
          {target.base && (
            <p className="git-base" title={target.base}>
              Since{" "}
              {target.base.length > 18 ? target.base.slice(0, 12) : target.base}
            </p>
          )}
          <div
            className="git-file-list"
            ref={list}
            onKeyDown={navigateFiles}
            aria-label="Changed files"
          >
            {groups.map(([scope, label]) => {
              const files = entries.filter((entry) => entry.scope === scope);
              if (!files.length) return null;
              return (
                <section
                  key={scope}
                  className="git-file-group"
                  aria-label={label}
                >
                  <h2>
                    {label}
                    <span>{files.length}</span>
                  </h2>
                  {files.map((entry) => {
                    const key = changeKey(entry);
                    const active = key === selectedKey;
                    const status =
                      scope === "untracked"
                        ? "Untracked"
                        : statuses[entry.status] || "Changed";
                    const slash = entry.path.lastIndexOf("/");
                    return (
                      <button
                        className="git-file"
                        key={key}
                        aria-current={active ? "true" : undefined}
                        aria-label={`${label}: ${entry.path}, ${status}`}
                        tabIndex={active ? 0 : -1}
                        title={
                          entry.previousPath
                            ? `${entry.previousPath} → ${entry.path}`
                            : entry.path
                        }
                        onClick={() => select(entry)}
                      >
                        <FileIcon path={entry.path} />
                        <span className="git-file-name">
                          <strong>{entry.path.slice(slash + 1)}</strong>
                          {slash >= 0 && (
                            <small>{entry.path.slice(0, slash)}</small>
                          )}
                        </span>
                        <span
                          className={`git-status ${entry.status}`}
                          aria-hidden="true"
                          title={status}
                        >
                          {scope === "untracked" ? "?" : entry.status}
                        </span>
                      </button>
                    );
                  })}
                </section>
              );
            })}
          </div>
        </aside>
        <section
          className="git-editor"
          aria-label="Git diff"
          aria-busy={
            updating ||
            (choice && !patch && !fileError && !listError ? true : undefined)
          }
        >
          {listError ? (
            <div className="git-empty" role="alert">
              <FileDiff size={29} />
              <strong>Git changes are unavailable</strong>
              <p>{listError.message}</p>
              {listError.code === "GIT_HELPER_UPGRADE" && (
                <button onClick={onUpgrade}>
                  Set Up / Upgrade SSH Helper…
                </button>
              )}
            </div>
          ) : choice ? (
            <>
              <header className="git-toolbar">
                <div className="git-current-file">
                  <FileIcon path={choice.path} />
                  <div>
                    <strong title={choice.path}>{choice.path}</strong>
                    <small
                      title={choice.previousPath || `${before} → ${after}`}
                    >
                      {choice.previousPath
                        ? `From ${choice.previousPath}`
                        : `${before} → ${after}`}
                    </small>
                  </div>
                </div>
                {parsed && (parsed.added > 0 || parsed.removed > 0) && (
                  <div
                    className="git-counts"
                    aria-label={`${parsed.added} additions, ${parsed.removed} deletions`}
                  >
                    <span className="add">+{parsed.added}</span>
                    <span className="delete">−{parsed.removed}</span>
                  </div>
                )}
                <div className="git-toolbar-actions">
                  <div
                    className="git-hunk-controls"
                    aria-label="Navigate changes"
                  >
                    <button
                      className="icon small"
                      aria-label="Previous change"
                      title="Previous change"
                      disabled={hunkIndex <= 0}
                      onClick={() => jumpToHunk(-1)}
                    >
                      <ArrowUp size={15} />
                    </button>
                    <button
                      className="icon small"
                      aria-label="Next change"
                      title="Next change"
                      disabled={!hunkCount || hunkIndex >= hunkCount - 1}
                      onClick={() => jumpToHunk(1)}
                    >
                      <ArrowDown size={15} />
                    </button>
                  </div>
                  <div className="git-layout" aria-label="Diff layout">
                    <button
                      aria-pressed={split}
                      aria-label="Side by side"
                      title="Side by side"
                      onClick={() => chooseLayout(true)}
                    >
                      <Columns2 size={15} />
                    </button>
                    <button
                      aria-pressed={!split}
                      aria-label="Inline"
                      title="Inline"
                      onClick={() => chooseLayout(false)}
                    >
                      <List size={16} />
                    </button>
                  </div>
                  {choice.status !== "D" && (
                    <button
                      className="icon"
                      aria-label="Open working file in editor"
                      title="Open working file in editor"
                      onClick={() =>
                        onOpen(
                          `${repository.replace(/\/$/, "")}/${choice.path}`,
                        )
                      }
                    >
                      <FileText size={16} />
                    </button>
                  )}
                </div>
              </header>
              {staleSelection && (
                <p className="git-notice" role="status">
                  The requested file is no longer listed in this comparison.
                </p>
              )}
              {!!hunkCount && split && (
                <div className="git-column-headings">
                  <span>{before}</span>
                  <span>{after}</span>
                </div>
              )}
              {!patch || !hunkCount ? (
                <div className="git-empty" aria-live="polite">
                  <FileDiff size={29} />
                  <strong>
                    {fileError
                      ? "Diff unavailable"
                      : !patch
                        ? "Reading diff…"
                        : patch.kind === "binary"
                          ? "Binary file changed"
                          : patch.kind === "large"
                            ? "Diff exceeds the display limit"
                            : choice.previousPath
                              ? statuses[choice.status]
                              : !parsed?.metadata.length
                                ? "No text changes"
                                : ["A", "D"].includes(choice.status)
                                  ? "Empty file"
                                  : "File metadata changed"}
                  </strong>
                  {fileError && <p>{fileError}</p>}
                  {patch?.kind === "large" && (
                    <p>
                      Islet can display up to 8,000 lines or 2 MiB per file.
                    </p>
                  )}
                  {choice.previousPath && (
                    <p>
                      {choice.previousPath} → {choice.path}
                    </p>
                  )}
                  {parsed?.metadata.map((line) => (
                    <p key={line}>{line}</p>
                  ))}
                </div>
              ) : (
                <div
                  className="git-diff-scroll"
                  ref={viewport}
                  tabIndex={0}
                  aria-label="Diff lines"
                >
                  {parsed?.hunks.map((hunk, index) => (
                    <section
                      className={`git-hunk${index === hunkIndex ? " current" : ""}`}
                      key={index}
                    >
                      <div className="git-hunk-header">{hunk.header}</div>
                      <DiffContent
                        hunk={hunk}
                        file={choice.path}
                        split={split}
                      />
                    </section>
                  ))}
                </div>
              )}
            </>
          ) : (
            <div className="git-empty" aria-live="polite">
              <FileDiff size={29} />
              <strong>
                {summary ? "No changes to review" : "Reading Git changes…"}
              </strong>
              {summary && (
                <p>
                  {target.file
                    ? "The requested file is no longer listed in this comparison."
                    : target.scope === "branch"
                      ? "HEAD and the merge base have the same contents."
                      : "The working tree and index are clean."}
                </p>
              )}
            </div>
          )}
        </section>
      </main>
    </>
  );
}
