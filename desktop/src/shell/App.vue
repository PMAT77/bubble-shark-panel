<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { ShellStateSnapshot } from '../main/types'

const state = ref<ShellStateSnapshot | null>(null)
const isMaximized = ref(false)
const showAddModal = ref(false)
const remoteName = ref('')
const remoteUrl = ref('')
const addError = ref('')
const adding = ref(false)
const restarting = ref(false)

let unsubscribe: (() => void) | null = null

const activeWorkspaceLabel = computed(() => {
  if (!state.value || state.value.activeWorkspaceId === 'local') {
    return '本机主机'
  }
  const found = state.value.remoteWorkspaces.find(w => w.id === state.value?.activeWorkspaceId)
  return found?.name || '远程服务器'
})

const isLocalWorkspace = computed(() => !state.value || state.value.activeWorkspaceId === 'local')

onMounted(async () => {
  state.value = await window.bspShell.getState()
  isMaximized.value = await window.bspShell.isWindowMaximized()
  unsubscribe = window.bspShell.onStateChange((next) => {
    state.value = next
  })
})

onBeforeUnmount(() => {
  unsubscribe?.()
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

async function handleInstallUpdate() {
  await window.bspShell.installUpdate()
}

function getWorkspaceInitial(name: string): string {
  return name.trim().slice(0, 1).toUpperCase() || 'R'
}
</script>

<template>
  <div class="shell-root">
    <!-- 顶部 40px 无边框标题栏 -->
    <header class="titlebar">
      <div class="titlebar-brand">
        <span class="flame-dot" />
        <span class="brand-name">BubbleSharkPanel</span>
        <span class="workspace-pill">{{ activeWorkspaceLabel }}</span>
        <span v-if="state?.runningInstanceCount" class="running-pill">
          <span class="running-dot" />
          {{ state.runningInstanceCount }} 个世界运行中
        </span>
      </div>

      <div class="titlebar-actions">
        <button
          v-if="state?.updateStatus.updateAvailable"
          class="update-badge-btn"
          type="button"
          :title="state.updateStatus.latestVersion ? `发现新版本 ${state.updateStatus.latestVersion}` : '发现新版本'"
          @click="handleInstallUpdate"
        >
          新版本 {{ state.updateStatus.latestVersion || '' }}
        </button>
        <button
          class="icon-btn"
          type="button"
          title="刷新当前页面"
          @click="window.bspShell.reloadActiveWorkspace()"
        >
          ↻
        </button>
        <button
          class="win-btn"
          type="button"
          title="最小化"
          @click="window.bspShell.minimizeWindow()"
        >
          ─
        </button>
        <button
          class="win-btn"
          type="button"
          :title="isMaximized ? '还原' : '最大化'"
          @click="handleToggleMaximize"
        >
          {{ isMaximized ? '❐' : '□' }}
        </button>
        <button
          class="win-btn win-btn-close"
          type="button"
          title="收进托盘 / 关闭"
          @click="window.bspShell.closeWindow()"
        >
          ✕
        </button>
      </div>
    </header>

    <div class="shell-body">
      <!-- 左侧 56px 工作区切换栏 -->
      <aside class="workspace-rail">
        <div class="rail-list">
          <button
            class="rail-item"
            :class="{ active: isLocalWorkspace }"
            type="button"
            title="本机桌面服务端"
            @click="selectWorkspace('local')"
          >
            <span class="rail-icon">本机</span>
            <span v-if="state?.runningInstanceCount" class="rail-badge">{{ state.runningInstanceCount }}</span>
          </button>

          <div
            v-for="remote in state?.remoteWorkspaces ?? []"
            :key="remote.id"
            class="rail-remote-wrap"
          >
            <button
              class="rail-item"
              :class="{ active: state?.activeWorkspaceId === remote.id }"
              type="button"
              :title="`${remote.name} (${remote.url})`"
              @click="selectWorkspace(remote.id)"
            >
              <span class="rail-icon">{{ getWorkspaceInitial(remote.name) }}</span>
            </button>
            <button
              class="rail-remove"
              type="button"
              title="移除此远程服务器"
              @click.stop="removeRemote(remote.id)"
            >
              ×
            </button>
          </div>
        </div>

        <button
          class="rail-add"
          type="button"
          title="连接远程 Linux / NAS 面板"
          @click="openAddModal"
        >
          +
        </button>
      </aside>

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
  background: #161412;
}

.titlebar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 40px;
  padding: 0 8px 0 14px;
  background: #1d1a17;
  border-bottom: 1px solid #2b2621;
  -webkit-app-region: drag;
}

.titlebar-brand {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 13px;
}

.flame-dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: #e8923a;
  box-shadow: 0 0 8px rgba(232, 146, 58, 0.7);
}

.brand-name {
  font-weight: 600;
  letter-spacing: 0.2px;
  color: #f6efe8;
}

.workspace-pill {
  padding: 2px 8px;
  border-radius: 999px;
  background: #2a241f;
  color: #e8923a;
  font-size: 12px;
}

.running-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(74, 173, 108, 0.16);
  color: #82d99d;
  font-size: 12px;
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
  -webkit-app-region: no-drag;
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

.workspace-rail {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: space-between;
  width: 56px;
  padding: 10px 0 12px;
  background: #1a1714;
  border-right: 1px solid #2b2621;
}

.rail-list {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  width: 100%;
  overflow-y: auto;
}

.rail-remote-wrap {
  position: relative;
}

.rail-remote-wrap:hover .rail-remove {
  opacity: 1;
}

.rail-remove {
  position: absolute;
  top: -4px;
  right: -4px;
  width: 16px;
  height: 16px;
  border: none;
  border-radius: 50%;
  background: #463a31;
  color: #f3ede6;
  font-size: 11px;
  line-height: 16px;
  padding: 0;
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.15s;
}

.rail-remove:hover {
  background: #c74747;
}

.rail-item,
.rail-add {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  border: 1px solid #302a24;
  border-radius: 10px;
  background: #231f1b;
  color: #c8beb2;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.15s;
}

.rail-item:hover,
.rail-add:hover {
  border-color: #e8923a;
  color: #fff;
}

.rail-item.active {
  border-color: #e8923a;
  background: rgba(232, 146, 58, 0.18);
  color: #f5b36b;
}

.rail-badge {
  position: absolute;
  right: -4px;
  bottom: -4px;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  border-radius: 999px;
  background: #47b56b;
  color: #0e1a11;
  font-size: 10px;
  line-height: 16px;
  text-align: center;
}

.rail-add {
  font-size: 20px;
  font-weight: 400;
  border-style: dashed;
}

.stage {
  position: relative;
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  background: radial-gradient(circle at 50% 35%, #221c17 0%, #161412 70%);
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
