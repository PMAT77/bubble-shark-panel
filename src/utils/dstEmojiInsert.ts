import { getCurrentScope, nextTick, onScopeDispose, unref, watch } from 'vue'

export interface TextSelectionRange {
  start: number
  end: number
}

export interface EmojiInsertionResult {
  value: string
  nextCursor: number
  inserted: boolean
}

export type TextFieldElement = HTMLInputElement | HTMLTextAreaElement

function clampOffset(offset: number, length: number): number {
  if (!Number.isFinite(offset)) {
    return length
  }
  return Math.max(0, Math.min(length, Math.trunc(offset)))
}

/**
 * 纯函数：在给定选区插入字符串（支持 UTF-16 代理对，超限时整枚拒绝不截断）。
 */
export function computeEmojiInsertion(
  currentValue: string,
  insertText: string,
  range?: Partial<TextSelectionRange> | null,
  maxLength?: number | null,
): EmojiInsertionResult {
  const len = currentValue.length
  const rawStart = range?.start ?? len
  const rawEnd = range?.end ?? rawStart
  const clampedStart = clampOffset(rawStart, len)
  const clampedEnd = clampOffset(rawEnd, len)
  const start = Math.min(clampedStart, clampedEnd)
  const end = Math.max(clampedStart, clampedEnd)

  const nextValue = `${currentValue.slice(0, start)}${insertText}${currentValue.slice(end)}`
  if (typeof maxLength === 'number' && maxLength > 0 && nextValue.length > maxLength) {
    return {
      value: currentValue,
      nextCursor: end,
      inserted: false,
    }
  }

  return {
    value: nextValue,
    nextCursor: start + insertText.length,
    inserted: true,
  }
}

function isTextFieldElement(value: unknown): value is TextFieldElement {
  if (!value || typeof value !== 'object') {
    return false
  }
  const tagName = (value as { tagName?: string }).tagName
  return tagName === 'INPUT' || tagName === 'TEXTAREA'
}

/**
 * 从 Naive UI `<NInput>` 模板 ref 或原生元素解析出底层 `<input>` / `<textarea>`。
 */
export function resolveNaiveInputElement(inputRef: unknown): TextFieldElement | null {
  const raw = unref(inputRef)
  if (!raw) {
    return null
  }
  if (isTextFieldElement(raw)) {
    return raw
  }
  if (typeof raw === 'object') {
    const candidate = raw as {
      inputElRef?: unknown
      textareaElRef?: unknown
      $el?: Element | null
    }
    const inputEl = unref(candidate.inputElRef)
    if (isTextFieldElement(inputEl)) {
      return inputEl
    }
    const textareaEl = unref(candidate.textareaElRef)
    if (isTextFieldElement(textareaEl)) {
      return textareaEl
    }
    const queried = candidate.$el?.querySelector?.('input, textarea')
    if (isTextFieldElement(queried)) {
      return queried
    }
  }
  return null
}

/**
 * 读取输入框有效选区。
 *
 * 未聚焦且光标仍在默认 0 位、同时输入框已有初始文本时，自动回退为末尾追加，
 * 避免“打开页面直接点表情按钮”误插到已有房间名最前面。
 */
export function resolveInputSelectionRange(
  el: Pick<TextFieldElement, 'selectionStart' | 'selectionEnd' | 'ownerDocument'> | null,
  currentValue: string,
  hasUserInteracted = false,
): TextSelectionRange {
  const len = currentValue.length
  if (!el || typeof el.selectionStart !== 'number' || typeof el.selectionEnd !== 'number') {
    return { start: len, end: len }
  }
  const doc = el.ownerDocument
  const isFocused = Boolean(doc && doc.activeElement === (el as unknown))
  if (isFocused || hasUserInteracted || el.selectionStart > 0 || el.selectionEnd > 0 || len === 0) {
    return {
      start: clampOffset(el.selectionStart, len),
      end: clampOffset(el.selectionEnd, len),
    }
  }
  return { start: len, end: len }
}

export interface DstEmojiInserterOptions {
  getValue: () => string
  setValue: (nextValue: string) => void
  getInputRef: () => unknown
  maxLength?: number | (() => number | undefined)
}

interface SelectionSnapshot extends TextSelectionRange {
  valueSnapshot: string
}

/**
 * 为绑定 `NInput` / 原生输入框创建光标感知的连续表情插入器。
 */
export function createDstEmojiInserter(options: DstEmojiInserterOptions) {
  let snapshot: SelectionSnapshot | null = null
  let hasUserInteracted = false
  let listenedEl: TextFieldElement | null = null

  function handleUserFocusOrSelect() {
    hasUserInteracted = true
  }

  function detachListeners() {
    if (!listenedEl) {
      return
    }
    listenedEl.removeEventListener('focus', handleUserFocusOrSelect)
    listenedEl.removeEventListener('click', handleUserFocusOrSelect)
    listenedEl.removeEventListener('keydown', handleUserFocusOrSelect)
    listenedEl.removeEventListener('select', handleUserFocusOrSelect)
    listenedEl = null
  }

  function attachListeners(el: TextFieldElement | null) {
    if (el === listenedEl) {
      return
    }
    detachListeners()
    if (!el || typeof el.addEventListener !== 'function') {
      return
    }
    listenedEl = el
    el.addEventListener('focus', handleUserFocusOrSelect)
    el.addEventListener('click', handleUserFocusOrSelect)
    el.addEventListener('keydown', handleUserFocusOrSelect)
    el.addEventListener('select', handleUserFocusOrSelect)
  }

  if (getCurrentScope()) {
    watch(
      () => resolveNaiveInputElement(options.getInputRef()),
      (el) => {
        attachListeners(el)
      },
      { immediate: true },
    )
    onScopeDispose(() => {
      detachListeners()
    })
  }

  function captureSelection(): TextSelectionRange {
    const currentValue = options.getValue()
    const el = resolveNaiveInputElement(options.getInputRef())
    attachListeners(el)
    const range = resolveInputSelectionRange(el, currentValue, hasUserInteracted)
    snapshot = {
      start: range.start,
      end: range.end,
      valueSnapshot: currentValue,
    }
    return range
  }

  function clearSelection() {
    snapshot = null
  }

  function resolveMaxLength(el: TextFieldElement | null): number | undefined {
    const explicit = typeof options.maxLength === 'function'
      ? options.maxLength()
      : options.maxLength
    if (typeof explicit === 'number' && explicit > 0) {
      return explicit
    }
    if (el && typeof el.maxLength === 'number' && el.maxLength > 0) {
      return el.maxLength
    }
    return undefined
  }

  function insert(emojiChar: string): boolean {
    const currentValue = options.getValue()
    const el = resolveNaiveInputElement(options.getInputRef())
    attachListeners(el)

    const range = snapshot && snapshot.valueSnapshot === currentValue
      ? { start: snapshot.start, end: snapshot.end }
      : resolveInputSelectionRange(el, currentValue, hasUserInteracted)

    const result = computeEmojiInsertion(
      currentValue,
      emojiChar,
      range,
      resolveMaxLength(el),
    )

    if (!result.inserted) {
      return false
    }

    snapshot = {
      start: result.nextCursor,
      end: result.nextCursor,
      valueSnapshot: result.value,
    }
    hasUserInteracted = true
    options.setValue(result.value)

    void nextTick(() => {
      const targetEl = resolveNaiveInputElement(options.getInputRef())
      if (!targetEl || (typeof targetEl.isConnected === 'boolean' && !targetEl.isConnected)) {
        return
      }
      if (typeof targetEl.setSelectionRange === 'function') {
        try {
          targetEl.setSelectionRange(result.nextCursor, result.nextCursor)
        }
        catch {
          // 某些浏览器在非活跃文本控件上调用 setSelectionRange 会抛错，忽略即可
        }
      }
    })

    return true
  }

  return {
    captureSelection,
    insert,
    clearSelection,
  }
}
