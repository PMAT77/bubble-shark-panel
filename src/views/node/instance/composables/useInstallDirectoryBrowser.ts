import { computed, ref, type Ref } from 'vue'
import type { DirectoryItem } from '@/api/modules/system'

/** 计算上一级目录；已到根（如 / 或 D:\）时返回空串，表示回到根目录列表 */
function resolveParentDirectory(targetPath: string): string {
  const trimmed = targetPath.replace(/[\\/]+$/, '')
  const separatorIndex = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  if (!trimmed || separatorIndex < 0) {
    return ''
  }
  const parent = trimmed.slice(0, separatorIndex)
  // 'D:' 这类盘符本身不是可列出的目录，同样回到根目录列表
  if (!parent || /^[a-z]:$/i.test(parent)) {
    return ''
  }
  return parent
}

export function useInstallDirectoryBrowser(
  installPath: Ref<string | undefined>,
  listDirectories: (path?: string) => Promise<{ data: DirectoryItem[] }>,
) {
  const dirBrowseVisible = ref(false)
  const dirBrowseLoading = ref(false)
  /** 当前列出的目录；空串表示最外层的位置列表 */
  const dirBrowsePath = ref('')
  const dirBrowseItems = ref<DirectoryItem[]>([])
  /** 上一级目录；null 表示已在最外层，再往上就回到位置列表 */
  const dirBrowseParentPath = computed(() => dirBrowsePath.value ? resolveParentDirectory(dirBrowsePath.value) : null)
  const dirBrowseError = ref('')
  /** 磁盘根（如 D:\ 或 /）：实例不能直接装在根上，这里提前挡掉 */
  const isRootBrowsePath = computed(() => /^([a-z]:[\\/]|[\\/])$/i.test(dirBrowsePath.value.trim()))
  /** 读取失败或停在根位置时，不允许把当前路径写回表单 */
  const canApplyBrowseDirectory = computed(() => (
    Boolean(dirBrowsePath.value) && !dirBrowseError.value && !isRootBrowsePath.value
  ))

  /** 列出目标目录下的子目录：返回 false 表示这次没读到，调用方可以退回根目录列表 */
  async function loadBrowseDirectories(targetPath?: string): Promise<boolean> {
    dirBrowseLoading.value = true
    dirBrowseError.value = ''
    try {
      const res = await listDirectories(targetPath)
      dirBrowseItems.value = (res.data ?? []).filter(item => item.type === 'directory')
      return true
    }
    catch {
      // 具体原因（目录不存在、没有读取权限等）由请求层统一提示，这里只补一句可操作的说明
      dirBrowseItems.value = []
      dirBrowseError.value = '这个目录打不开，可以返回上一级或换一个目录再试'
      return false
    }
    finally {
      dirBrowsePath.value = targetPath?.trim() ?? ''
      dirBrowseLoading.value = false
    }
  }

  async function openDirectoryBrowser() {
    dirBrowseVisible.value = true
    const preferredPath = installPath.value?.trim()
    // 已填写安装目录时优先定位到它；打不开就退回根目录列表，不把用户留在空列表里
    if (!preferredPath || !(await loadBrowseDirectories(preferredPath))) {
      await loadBrowseDirectories()
    }
  }

  function enterBrowseDirectory(item: DirectoryItem) {
    if (item.type !== 'directory') {
      return
    }
    void loadBrowseDirectories(item.path)
  }

  function goBrowseParentDirectory() {
    if (dirBrowseParentPath.value === null) {
      return
    }
    void loadBrowseDirectories(dirBrowseParentPath.value || undefined)
  }

  function applyBrowseDirectory() {
    if (!canApplyBrowseDirectory.value) {
      return
    }
    installPath.value = dirBrowsePath.value
    dirBrowseVisible.value = false
  }

  function closeDirectoryBrowser() {
    dirBrowseVisible.value = false
  }

  return {
    dirBrowseVisible, dirBrowseLoading, dirBrowsePath, dirBrowseParentPath, dirBrowseItems,
    dirBrowseError, isRootBrowsePath, canApplyBrowseDirectory, openDirectoryBrowser, closeDirectoryBrowser,
    enterBrowseDirectory, goBrowseParentDirectory, applyBrowseDirectory,
  }
}
