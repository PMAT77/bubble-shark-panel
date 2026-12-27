<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { getChristmasWindowInfo, isChristmasPreviewSearch } from '@shared/christmas-egg'
import brandLogoMask from './assets/brand-logo-mask.png'
import type { ShellStateSnapshot } from '../main/types'

const state = ref<ShellStateSnapshot | null>(null)
const isMaximized = ref(false)
const showAddModal = ref(false)
const remoteName = ref('')
const remoteUrl = ref('')
const addError = ref('')
const adding = ref(false)
const restarting = ref(false)
const checkingUpdate = ref(false)
const isChristmasSeason = ref(false)
const hatBouncing = ref(false)

let unsubscribe: (() => void) | null = null
let christmasTimer: number | null = null
let hatBounceTimer: number | null = null
let brandTapTimestamps: number[] = []

function refreshChristmasWindow() {
  const forcePreview = isChristmasPreviewSearch(window.location.search)
  isChristmasSeason.value = getChristmasWindowInfo(new Date(), { forcePreview }).active
}

async function handleBrandClick() {
  if (!isChristmasSeason.value) return
  const now = Date.now()
  brandTapTimestamps = brandTapTimestamps.filter(ts => now - ts <= 1500)
  brandTapTimestamps.push(now)
  if (brandTapTimestamps.length < 3) return
  brandTapTimestamps = []

  hatBouncing.value = false
  if (hatBounceTimer !== null) {
    window.clearTimeout(hatBounceTimer)
  }
  requestAnimationFrame(() => {
    hatBouncing.value = true
    hatBounceTimer = window.setTimeout(() => {
      hatBouncing.value = false
      hatBounceTimer = null
    }, 520)
  })
  await window.bspShell.triggerChristmasEgg()
}

const isLocalWorkspace = computed(() => !state.value || state.value.activeWorkspaceId === 'local')

onMounted(async () => {
  refreshChristmasWindow()
  christmasTimer = window.setInterval(refreshChristmasWindow, 60_000)
  state.value = await window.bspShell.getState()
  isMaximized.value = await window.bspShell.isWindowMaximized()
  unsubscribe = window.bspShell.onStateChange((next) => {
    state.value = next
  })
})

onBeforeUnmount(() => {
  unsubscribe?.()
  if (christmasTimer !== null) {
    window.clearInterval(christmasTimer)
    christmasTimer = null
  }
  if (hatBounceTimer !== null) {
    window.clearTimeout(hatBounceTimer)
    hatBounceTimer = null
  }
})

async function openAddModal() {
  remoteName.value = ''
  remoteUrl.value = ''
  addError.value = ''
  showAddModal.value = true
  await window.bspShell.setOverlayOpen(true)
}

async function closeAddModal() {
  showAddModal.value = false
  addError.value = ''
  await window.bspShell.setOverlayOpen(false)
}

async function submitRemoteWorkspace() {
  if (adding.value) return
  adding.value = true
  addError.value = ''
  try {
    const res = await window.bspShell.addRemoteWorkspace({
      name: remoteName.value,
      url: remoteUrl.value,
    })
    if (!res.ok) {
      addError.value = res.error || '添加失败'
      return
    }
    await closeAddModal()
  }
  finally {
    adding.value = false
  }
}

async function removeRemote(id: string) {
  await window.bspShell.removeRemoteWorkspace(id)
}

async function selectWorkspace(id: string) {
  if (showAddModal.value) {
    await closeAddModal()
  }
  await window.bspShell.selectWorkspace(id)
}

async function handleToggleMaximize() {
  const res = await window.bspShell.toggleMaximizeWindow()
  isMaximized.value = res.maximized
}

async function handleReloadWorkspace() {
  await window.bspShell.reloadActiveWorkspace()
}

async function handleMinimizeWindow() {
  await window.bspShell.minimizeWindow()
}

async function handleCloseWindow() {
  await window.bspShell.closeWindow()
}

async function handleRestartBackend() {
  if (restarting.value) return
  restarting.value = true
  try {
    await window.bspShell.restartBackend()
  }
  finally {
    restarting.value = false
  }
}

async function handleRespondCert(trust: boolean) {
  const prompt = state.value?.trayPromptPendingCert
  if (!prompt) return
  await window.bspShell.respondCertificatePrompt(prompt.requestId, trust)
}

const updateActionLabel = computed(() => {
  const status = state.value?.updateStatus
  if (!status) return ''
  if (status.stage === 'installing') return '准备安装…'
  if (status.stage === 'downloaded' || status.downloaded) {
    return status.latestVersion ? `重启安装 v${status.latestVersion}` : '重启安装'
  }
  if (status.stage === 'downloading' || status.downloading) {
    return `下载中 ${status.progressPercent ?? 0}%`
  }
  if (status.stage === 'error' && status.updateAvailable) {
    return '更新失败 · 重试'
  }
  if (status.updateAvailable) {
    return status.latestVersion ? `新版本 v${status.latestVersion}` : '发现新版本'
  }
  return ''
})

const updateActionTitle = computed(() => {
  const status = state.value?.updateStatus
  if (!status) return ''
  if (status.stage === 'installing') return '正在安全停服并启动安装程序'
  if (status.stage === 'downloaded' || status.downloaded) return '点击安全停服并静默安装新版'
  if (status.stage === 'downloading' || status.downloading) return '正在后台下载更新包，不影响运行中的世界'
  if (status.stage === 'error' && status.error) return status.error
  if (status.isPortable) return '前往发布页手动下载便携版'
  return status.latestVersion ? `点击下载新版本 v${status.latestVersion}` : '发现新版本'
})

const updateActionDisabled = computed(() => {
  const status = state.value?.updateStatus
  return Boolean(status && (status.stage === 'downloading' || status.downloading || status.stage === 'installing'))
})

async function handleUpdateBadgeClick() {
  const status = state.value?.updateStatus
  if (!status || updateActionDisabled.value) return
  if (status.stage === 'downloaded' || status.downloaded) {
    await window.bspShell.quitAndInstallUpdate()
    return
  }
  await window.bspShell.downloadUpdate()
}

async function handleCheckForUpdates() {
  if (checkingUpdate.value) return
  checkingUpdate.value = true
  try {
    await window.bspShell.checkForUpdates()
  }
  finally {
    checkingUpdate.value = false
  }
}

async function handleOpenReleaseNotes() {
  await window.bspShell.openReleaseNotes()
}
</script>

<template>
  <div class="shell-root">
    <!-- 顶部 40px 无边框标题栏 -->
    <header class="titlebar">
      <div class="titlebar-left">
        <div
          class="titlebar-brand"
          :class="{ 'is-festive': isChristmasSeason }"
          :title="isChristmasSeason ? '连点 3 次有圣诞惊喜' : undefined"
          @click="handleBrandClick"
        >
          <span class="brand-icon-wrap" :style="{ '--brand-mask': `url(${brandLogoMask})` }">
            <span class="brand-icon-mark" aria-hidden="true" />
            <svg
              v-if="isChristmasSeason"
              viewBox="0 0 28 24"
              class="shell-santa-hat"
              :class="{ 'is-bouncing': hatBouncing }"
              aria-hidden="true"
            >
              <path
                d="M4 17 C5 8, 13 3, 21 7.5 C23.5 9, 24.5 11, 24.5 13 L20 13 C19 10.5, 17 9.5, 15 10.5 C18.5 12.5, 20.5 15, 20.5 17 Z"
                fill="#D63B3B"
                stroke="#3A1010"
                stroke-width="1.2"
                stroke-linejoin="round"
              />
              <rect x="2" y="16" width="20" height="5" rx="2.5" fill="#FAF6F0" stroke="#6E5F52" stroke-width="0.9" />
              <circle cx="24.8" cy="13.4" r="2.7" fill="#FAF6F0" stroke="#6E5F52" stroke-width="0.9" />
            </svg>
          </span>
          <span class="brand-name">BubbleSharkPanel</span>
        </div>

        <nav class="workspace-capsules" aria-label="工作区切换">
          <button
            class="capsule-btn"
            :class="{ active: isLocalWorkspace }"
            type="button"
            title="本机电脑桌面服务端"
            @click="selectWorkspace('local')"
          >
            本机电脑
          </button>

          <div
            v-for="remote in state?.remoteWorkspaces ?? []"
            :key="remote.id"
            class="capsule-remote-wrap"
          >
            <button
              class="capsule-btn capsule-remote-btn"
              :class="{ active: state?.activeWorkspaceId === remote.id }"
              type="button"
              :title="`${remote.name} (${remote.url})`"
              @click="selectWorkspace(remote.id)"
            >
              <span class="capsule-label">{{ remote.name }}</span>
            </button>
            <button
              class="capsule-remove"
              type="button"
              title="移除此远程服务器"
              @click.stop="removeRemote(remote.id)"
            >
              ×
            </button>
          </div>

          <button
            class="capsule-add"
            type="button"
            title="连接远程 Linux / NAS 面板"
            @click="openAddModal"
          >
            +
          </button>
        </nav>
      </div>

      <div class="titlebar-actions">
        <span v-if="state?.runningInstanceCount" class="running-pill">
          <span class="running-dot" />
          {{ state.runningInstanceCount }} 个世界运行中
        </span>
        <button
          v-if="updateActionLabel"
          class="update-badge-btn"
          type="button"
          :disabled="updateActionDisabled"
          :title="updateActionTitle"
          @click="handleUpdateBadgeClick"
        >
          {{ updateActionLabel }}
        </button>
        <button
          v-else
          class="version-btn"
          type="button"
          :disabled="checkingUpdate"
          title="检查桌面端更新"
          @click="handleCheckForUpdates"
        >
          v{{ state?.version || '1.4.2' }}
        </button>
        <button
          class="release-notes-btn"
          type="button"
          title="查看更新日志"
          @click="handleOpenReleaseNotes"
        >
          更新日志
          <span v-if="state?.hasUnreadReleaseNotes" class="release-notes-unread-dot" aria-label="有未读更新日志" />
        </button>
        <button
          class="icon-btn"
          type="button"
          title="刷新当前页面"
          @click="handleReloadWorkspace"
        >
          <svg class="titlebar-action-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M14 8a6 6 0 1 1-6-6c1.68 0 3.29.67 4.49 1.83L14 5.33" />
            <path d="M14 2v3.33h-3.33" />
          </svg>
        </button>
        <button
          class="win-btn"
          type="button"
          title="最小化"
          @click="handleMinimizeWindow"
        >
          <svg class="titlebar-action-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M3.4 8h9.2" />
          </svg>
        </button>
        <button
          class="win-btn"
          type="button"
          :title="isMaximized ? '还原' : '最大化'"
          @click="handleToggleMaximize"
        >
          <svg class="titlebar-action-icon" viewBox="0 0 16 16" aria-hidden="true">
            <template v-if="isMaximized">
              <path d="M6 3.5h6.5v6.5" />
              <rect x="3.6" y="6" width="6.4" height="6.4" rx="0.8" />
            </template>
            <rect v-else x="3.5" y="3.5" width="9" height="9" rx="0.8" />
          </svg>
        </button>
        <button
          class="win-btn win-btn-close"
          type="button"
          title="收进托盘 / 关闭"
          @click="handleCloseWindow"
        >
          <svg class="titlebar-action-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6" />
          </svg>
        </button>
      </div>
    </header>

    <div class="shell-body">
      <!-- 内容主区域：正常时由 WebContentsView 覆盖；启动中/错误/弹窗时由底板承载 -->
      <main class="stage">
        <div v-if="isLocalWorkspace && state?.backend.phase !== 'ready'" class="status-panel">
          <template v-if="state?.backend.phase === 'error'">
            <div class="status-title status-error">本地服务端启动失败</div>
            <div class="status-detail">{{ state.backend.error }}</div>
            <button class="primary-btn" type="button" :disabled="restarting" @click="handleRestartBackend">
              {{ restarting ? '正在重启...' : '重新启动本地服务' }}
            </button>
          </template>
          <template v-else>
            <div class="spinner" />
            <div class="status-title">正在启动本地面板服务...</div>
          </template>
        </div>

        <!-- 添加远程工作区弹窗 -->
        <div v-if="showAddModal" class="modal-backdrop">
          <div class="modal-card">
            <div class="modal-header">连接远程面板</div>
            <div class="form-field">
              <label>显示名称</label>
              <input v-model="remoteName" type="text" placeholder="例如：家里的 NAS / 阿里云服" maxlength="32" />
            </div>
            <div class="form-field">
              <label>面板地址</label>
              <input
                v-model="remoteUrl"
                type="text"
                placeholder="https://192.168.1.10:8888"
                @keyup.enter="submitRemoteWorkspace"
              />
            </div>
            <div v-if="addError" class="form-error">{{ addError }}</div>
            <div class="modal-actions">
              <button class="ghost-btn" type="button" @click="closeAddModal">取消</button>
              <button class="primary-btn" type="button" :disabled="adding" @click="submitRemoteWorkspace">
                {{ adding ? '连接中...' : '添加并切换' }}
              </button>
            </div>
          </div>
        </div>

        <!-- 远程自签名证书确认弹窗 -->
        <div v-else-if="state?.trayPromptPendingCert" class="modal-backdrop">
          <div class="modal-card">
            <div class="modal-header">是否信任此服务器证书？</div>
            <div class="cert-info">
              <div><strong>工作区：</strong>{{ state.trayPromptPendingCert.workspaceName }}</div>
              <div><strong>地址：</strong>{{ state.trayPromptPendingCert.url }}</div>
              <div><strong>签发者：</strong>{{ state.trayPromptPendingCert.issuerName }}</div>
              <div class="cert-fp"><strong>指纹：</strong>{{ state.trayPromptPendingCert.fingerprint }}</div>
            </div>
            <div class="modal-actions">
              <button class="ghost-btn" type="button" @click="handleRespondCert(false)">拒绝</button>
              <button class="primary-btn" type="button" @click="handleRespondCert(true)">信任此证书并继续</button>
            </div>
          </div>
        </div>
      </main>
    </div>
  </div>
</template>

<style scoped>
.shell-root {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  background: #141210;
}

.titlebar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  height: 40px;
  padding: 0 8px 0 12px;
  background: #1b1714;
  border-bottom: 1px solid #2b251f;
  -webkit-app-region: drag;
  user-select: none;
}

.titlebar-left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.titlebar-brand {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  flex-shrink: 0;
  -webkit-app-region: no-drag;
}

.titlebar-brand.is-festive {
  cursor: pointer;
}

.brand-icon-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  flex-shrink: 0;
}

.brand-icon-mark {
  width: 22px;
  height: 22px;
  display: block;
  background-color: #faf4ec;
  -webkit-mask-image: var(--brand-mask);
  mask-image: var(--brand-mask);
  -webkit-mask-position: center;
  mask-position: center;
  -webkit-mask-repeat: no-repeat;
  mask-repeat: no-repeat;
  -webkit-mask-size: contain;
  mask-size: contain;
}

.shell-santa-hat {
  position: absolute;
  top: -8px;
  left: 3px;
  width: 18px;
  height: 16px;
  pointer-events: none;
  transform: rotate(-10deg);
  transform-origin: center bottom;
  filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.45));
}

@media (prefers-reduced-motion: no-preference) {
  .shell-santa-hat.is-bouncing {
    animation: shell-hat-bounce 480ms cubic-bezier(0.22, 1.4, 0.36, 1);
  }
}

@keyframes shell-hat-bounce {
  0% {
    transform: rotate(-10deg) translateY(0) scale(1);
  }
  35% {
    transform: rotate(12deg) translateY(-3px) scale(1.18);
  }
  65% {
    transform: rotate(-16deg) translateY(1px) scale(0.95);
  }
  100% {
    transform: rotate(-10deg) translateY(0) scale(1);
  }
}

.brand-name {
  font-weight: 600;
  letter-spacing: 0.2px;
  color: #f6efe8;
}

.workspace-capsules {
  display: flex;
  align-items: center;
  gap: 4px;
  max-width: 52vw;
  padding: 2px;
  border: 1px solid #2c251f;
  border-radius: 8px;
  background: #13100e;
  overflow-x: auto;
  scrollbar-width: none;
  -webkit-app-region: no-drag;
}

.workspace-capsules::-webkit-scrollbar {
  display: none;
}

.capsule-btn {
  display: inline-flex;
  align-items: center;
  height: 24px;
  padding: 0 10px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: #aba095;
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 0.15s, color 0.15s;
}

.capsule-btn:hover {
  color: #f3ede6;
}

.capsule-btn.active {
  background: rgba(232, 146, 58, 0.2);
  color: #f5b36b;
  font-weight: 600;
}

.capsule-remote-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
}

.capsule-remote-btn {
  padding-right: 18px;
}

.capsule-label {
  max-width: 120px;
  overflow: hidden;
  text-overflow: ellipsis;
}

.capsule-remove {
  position: absolute;
  top: 50%;
  right: 3px;
  transform: translateY(-50%);
  width: 14px;
  height: 14px;
  border: none;
  border-radius: 50%;
  background: transparent;
  color: #8f8479;
  font-size: 11px;
  line-height: 14px;
  padding: 0;
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.15s, background-color 0.15s, color 0.15s;
}

.capsule-remote-wrap:hover .capsule-remove,
.capsule-remove:focus-visible {
  opacity: 1;
}

.capsule-remove:hover {
  background: #c74747;
  color: #fff;
}

.capsule-add {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 24px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: #8f8479;
  font-size: 14px;
  cursor: pointer;
  flex-shrink: 0;
}

.capsule-add:hover {
  color: #f5b36b;
  background: rgba(232, 146, 58, 0.12);
}

.running-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 10px;
  border-radius: 999px;
  background: rgba(71, 181, 107, 0.16);
  color: #82d99d;
  font-size: 12px;
  white-space: nowrap;
}

.running-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #55c77a;
}

.titlebar-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  -webkit-app-region: no-drag;
}

.version-btn {
  height: 24px;
  padding: 0 8px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: #aba095;
  font-size: 12px;
  cursor: pointer;
}

.version-btn:hover:not(:disabled) {
  background: #2a241f;
  color: #f3ede6;
}

.version-btn:disabled {
  opacity: 0.6;
  cursor: wait;
}

.update-badge-btn {
  height: 24px;
  padding: 0 10px;
  border: 1px solid rgba(232, 146, 58, 0.5);
  border-radius: 999px;
  background: rgba(232, 146, 58, 0.16);
  color: #f5b36b;
  font-size: 12px;
  cursor: pointer;
}

.update-badge-btn:hover {
  background: rgba(232, 146, 58, 0.24);
}

.release-notes-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: #aba095;
  font-size: 12px;
  cursor: pointer;
}

.release-notes-btn:hover {
  background: #2a241f;
  color: #f3ede6;
}

.release-notes-unread-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: #e8923a;
}

.icon-btn,
.win-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 28px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: #bfb5aa;
  font-size: 13px;
  cursor: pointer;
}

.titlebar-action-icon {
  width: 15px;
  height: 15px;
  display: block;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.4;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.icon-btn:hover,
.win-btn:hover {
  background: #2c2722;
  color: #fff;
}

.win-btn-close:hover {
  background: #b93c3c;
  color: #fff;
}

.shell-body {
  display: flex;
  flex: 1;
  min-height: 0;
}

.stage {
  position: relative;
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  background: radial-gradient(circle at 50% 35%, #221c17 0%, #141210 70%);
}

.status-panel {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 14px;
  max-width: 460px;
  text-align: center;
}

.spinner {
  width: 30px;
  height: 30px;
  border: 3px solid #302a24;
  border-top-color: #e8923a;
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

.status-title {
  font-size: 15px;
  color: #e9dfd5;
}

.status-error {
  color: #f08080;
}

.status-detail {
  padding: 10px 14px;
  border-radius: 8px;
  background: #211c19;
  color: #cbbeb2;
  font-size: 13px;
  word-break: break-word;
  user-select: text;
}

.modal-backdrop {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(12, 10, 9, 0.82);
}

.modal-card {
  width: 420px;
  padding: 22px;
  border: 1px solid #352e27;
  border-radius: 12px;
  background: #1f1b18;
  box-shadow: 0 20px 50px rgba(0, 0, 0, 0.55);
}

.modal-header {
  margin-bottom: 16px;
  font-size: 16px;
  font-weight: 600;
  color: #f7efe7;
}

.form-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: 14px;
}

.form-field label {
  font-size: 12px;
  color: #b7aba0;
}

.form-field input {
  height: 36px;
  padding: 0 10px;
  border: 1px solid #3b332b;
  border-radius: 8px;
  background: #141210;
  color: #f3ede6;
  outline: none;
}

.form-field input:focus {
  border-color: #e8923a;
}

.form-error {
  margin-bottom: 12px;
  color: #f08080;
  font-size: 13px;
}

.cert-info {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: 18px;
  padding: 12px;
  border-radius: 8px;
  background: #161311;
  font-size: 13px;
  color: #d6cbc0;
  word-break: break-all;
  user-select: text;
}

.modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
}

.primary-btn,
.ghost-btn {
  height: 34px;
  padding: 0 16px;
  border-radius: 8px;
  font-size: 13px;
  cursor: pointer;
}

.primary-btn {
  border: none;
  background: #e8923a;
  color: #1a120a;
  font-weight: 600;
}

.primary-btn:hover:not(:disabled) {
  background: #f3a14c;
}

.primary-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.ghost-btn {
  border: 1px solid #3c342d;
  background: transparent;
  color: #d1c6bb;
}

.ghost-btn:hover {
  background: #2b2520;
}
</style>
