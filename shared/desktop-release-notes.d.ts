export type ReleaseNoteSectionKey = 'added' | 'fixed' | 'improved'

export interface ReleaseNoteItem {
  text: string
  scope?: string | null
}

export interface ReleaseNoteVersionEntry {
  version: string
  date: string | null
  summary: string
  added: ReleaseNoteItem[]
  fixed: ReleaseNoteItem[]
  improved: ReleaseNoteItem[]
  releaseUrl?: string | null
  source: 'git' | 'changelog' | 'github' | 'fallback'
}

export interface DesktopReleaseNotesBundle {
  generatedAt: string
  currentVersion: string
  versions: ReleaseNoteVersionEntry[]
}

export type DesktopReleaseNotesOpenReason = 'auto' | 'manual'

export interface DesktopReleaseNotesState {
  currentVersion: string
  lastSeenVersion: string | null
  hasUnread: boolean
  currentEntry: ReleaseNoteVersionEntry | null
  versions: ReleaseNoteVersionEntry[]
  availableUpdate: ReleaseNoteVersionEntry | null
  releaseUrl: string
}

export interface GitReleaseCommitInput {
  hash?: string
  subject: string
  date?: string
}

export function normalizeReleaseVersion(raw: string | null | undefined): string

export function mapReleaseScopeLabel(rawScope: string | null | undefined): string | null

export function buildEmptyReleaseNoteEntry(
  version: string,
  date?: string | null,
  releaseUrl?: string | null,
  source?: ReleaseNoteVersionEntry['source'],
): ReleaseNoteVersionEntry

export function summarizeGitCommitsToReleaseNotes(
  commits: ReadonlyArray<string | GitReleaseCommitInput>,
  version: string,
  date?: string | null,
  options?: { releaseUrl?: string | null, source?: ReleaseNoteVersionEntry['source'] },
): ReleaseNoteVersionEntry

export function parseChangelogToReleaseNotes(
  markdown: string,
  maxVersions?: number,
): ReleaseNoteVersionEntry[]

export function simplifyGithubReleaseBody(
  bodyOrNotes: string | Array<{ version?: string | null, note?: string | null }> | null | undefined,
  version: string,
  publishedAt?: string | null,
  releaseUrl?: string | null,
): ReleaseNoteVersionEntry
