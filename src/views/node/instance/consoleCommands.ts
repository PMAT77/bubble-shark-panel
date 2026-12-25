import { findDstPrefabByCode } from './dstPrefabDictionary'

export type ConsoleCommandCategoryId = 'world' | 'player' | 'items' | 'cleanup' | 'admin'
export type ConsoleCommandFilterCategory = 'all' | 'favorites' | ConsoleCommandCategoryId
export type ConsoleCommandTargetScope = 'single' | 'player' | 'all_capable'

export interface ConsoleCommandCategoryOption {
  id: ConsoleCommandCategoryId
  label: string
}

export const CONSOLE_COMMAND_CATEGORIES: readonly ConsoleCommandCategoryOption[] = [
  { id: 'world', label: '世界与时间' },
  { id: 'player', label: '玩家辅助' },
  { id: 'items', label: '物资与生成' },
  { id: 'cleanup', label: '地图与清理' },
  { id: 'admin', label: '房管与公告' },
]

export type ConsoleCommandParamType = 'player' | 'prefab' | 'number' | 'select' | 'text' | 'textarea'

export interface ConsoleCommandParamDef {
  key: string
  label: string
  type: ConsoleCommandParamType
  placeholder?: string
  required?: boolean
  defaultValue?: string | number
  min?: number
  max?: number
  step?: number
  maxLength?: number
  allowEmoji?: boolean
  fullWidth?: boolean
  options?: readonly { label: string, value: string }[]
}

export interface ConsoleCommandDef {
  id: string
  name: string
  slashKeywords: readonly string[]
  category: ConsoleCommandCategoryId
  description: string
  targetScope: ConsoleCommandTargetScope
  dangerous?: boolean
  dangerConfirmText?: string
  params: readonly ConsoleCommandParamDef[]
  previewLua: string
  buildLua: (values: Record<string, string | number>) => string
}

export interface ConsoleFavoriteBuiltin {
  id: string
  kind: 'builtin'
  commandId: string
  createdAt: string
}

export interface ConsoleFavoriteCustom {
  id: string
  kind: 'custom'
  name: string
  command: string
  description: string
  createdAt: string
}

export type ConsoleFavoriteItem = ConsoleFavoriteBuiltin | ConsoleFavoriteCustom

export interface SlashCommandSuggestion {
  key: string
  kind: 'builtin' | 'custom'
  title: string
  subtitle: string
  categoryLabel: string
  dangerous?: boolean
  hasParams: boolean
  isFavorite: boolean
  commandId?: string
  customCommand?: string
  commandDef?: ConsoleCommandDef
}

export const ALL_RUNNING_WORLDS_VALUE = '__all__'

export interface ConsoleCommandSubmitPayload {
  command: string
  title: string
  commandId?: string
  targetMode: 'single' | 'all'
}

export const QUICK_STARTER_COMMAND_IDS: readonly string[] = [
  'world-save',
  'player-list-online',
  'player-revive-all',
  'world-skip-days',
  'world-set-season',
]

const CATEGORY_LABEL_MAP: Record<ConsoleCommandCategoryId, string> = {
  world: '世界与时间',
  player: '玩家辅助',
  items: '物资与生成',
  cleanup: '地图与清理',
  admin: '房管与公告',
}

export function consoleCommandCategoryLabel(category: ConsoleCommandCategoryId): string {
  return CATEGORY_LABEL_MAP[category]
}

export function luaQuote(value: string): string {
  return `"${value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\0/g, '\\0')
    .replace(/[\u2028\u2029]/g, '\\n')}"`
}

function asString(value: string | number | undefined): string {
  return value === undefined ? '' : String(value).trim()
}

function asInt(value: string | number | undefined, fallback: number, min: number, max: number): number {
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.max(min, Math.min(max, Math.round(num)))
}

function asFloat(value: string | number | undefined, fallback: number, min: number, max: number): number {
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.max(min, Math.min(max, Number(num.toFixed(2))))
}

function buildFindPlayerSnippet(targetExpr: string, varName = '_p'): string {
  return (
    `local ${varName}=(UserToPlayer and UserToPlayer(${targetExpr})) or nil;`
    + `if not ${varName} then for _,_v in ipairs(AllPlayers) do if _v.userid==${targetExpr} or _v.name==${targetExpr} then ${varName}=_v break end end end;`
  )
}

const SEASON_LABELS: Record<string, string> = {
  autumn: '秋天',
  winter: '冬天',
  spring: '春天',
  summer: '夏天',
}

const PHASE_LABELS: Record<string, string> = {
  day: '白天',
  dusk: '黄昏',
  night: '夜晚',
}

/**
 * 面向 DST 专用服务器真实可用的内置指令大全（全部严禁使用单机 ThePlayer）。
 */
export const CONSOLE_COMMANDS: readonly ConsoleCommandDef[] = [
  // ── 世界与时间 ──────────────────────────────────────────────────────────
  {
    id: 'world-save',
    name: '保存当前世界',
    slashKeywords: ['保存', '存档', 'save', 'bc', 'cd'],
    category: 'world',
    description: '立即通知当前世界写入一次存档快照',
    targetScope: 'all_capable',
    params: [],
    previewLua: 'c_save()',
    buildLua: () => 'c_save();print("已发起世界保存")',
  },
  {
    id: 'world-status',
    name: '查看世界天数与季节',
    slashKeywords: ['天数', '季节', '状态', 'day', 'season', 'status'],
    category: 'world',
    description: '读取当前世界的天数、季节、阶段与天气情况',
    targetScope: 'single',
    params: [],
    previewLua: 'TheWorld.state.cycles / season',
    buildLua: () => (
      'local _s=TheWorld and TheWorld.state;if not _s then error("BSP_USER:世界状态尚未加载") end;'
      + 'local _sn={autumn="秋天",winter="冬天",spring="春天",summer="夏天"};'
      + 'local _ph={day="白天",dusk="黄昏",night="夜晚"};'
      + 'print("第 "..tostring((_s.cycles or 0)+1).." 天 · "..(_sn[_s.season] or tostring(_s.season))'
      + '.." · "..(_ph[_s.phase] or tostring(_s.phase))..(_s.israining and " · 下雨中" or " · 晴天"))'
    ),
  },
  {
    id: 'world-skip-days',
    name: '跳过指定天数',
    slashKeywords: ['跳天', '跳过', '天数', 'skip', 'day', 'tt'],
    category: 'world',
    description: '将世界时间往后推进 N 天（推进多天时可能卡顿数秒）',
    targetScope: 'single',
    params: [
      { key: 'days', label: '跳过天数', type: 'number', defaultValue: 1, min: 1, max: 30, step: 1, required: true },
    ],
    previewLua: 'TheWorld:PushEvent("ms_nextcycle")',
    buildLua: (values) => {
      const days = asInt(values.days, 1, 1, 30)
      return `for _i=1,${days} do TheWorld:PushEvent("ms_nextcycle") end;print("已推进 ${days} 天，当前第 "..tostring((TheWorld.state.cycles or 0)+1).." 天")`
    },
  },
  {
    id: 'world-next-phase',
    name: '跳到下一时段',
    slashKeywords: ['时段', '白天', '黄昏', '夜晚', 'nextphase', 'sd'],
    category: 'world',
    description: '将当前时间推进到下一时段（白天 → 黄昏 → 夜晚）',
    targetScope: 'single',
    params: [],
    previewLua: 'TheWorld:PushEvent("ms_nextphase")',
    buildLua: () => (
      'TheWorld:PushEvent("ms_nextphase");'
      + 'local _ph={day="白天",dusk="黄昏",night="夜晚"};'
      + 'print("已切换到 "..(_ph[TheWorld.state.phase] or tostring(TheWorld.state.phase)))'
    ),
  },
  {
    id: 'world-set-phase',
    name: '切换当前时段',
    slashKeywords: ['白天', '黄昏', '黑夜', '天亮', '天黑', 'phase'],
    category: 'world',
    description: '立即把当前时间切换到白天、黄昏或夜晚',
    targetScope: 'single',
    params: [
      {
        key: 'phase',
        label: '目标时段',
        type: 'select',
        defaultValue: 'day',
        required: true,
        options: [
          { label: '白天', value: 'day' },
          { label: '黄昏', value: 'dusk' },
          { label: '夜晚', value: 'night' },
        ],
      },
    ],
    previewLua: 'TheWorld:PushEvent("ms_setphase", "day")',
    buildLua: (values) => {
      const phase = asString(values.phase) || 'day'
      const label = PHASE_LABELS[phase] ?? phase
      return `TheWorld:PushEvent("ms_setphase",${luaQuote(phase)});print("已切换时段为${label}")`
    },
  },
  {
    id: 'world-set-season',
    name: '切换季节',
    slashKeywords: ['季节', '秋天', '冬天', '春天', '夏天', 'season', 'jj'],
    category: 'world',
    description: '将世界季节立即切换为秋 / 冬 / 春 / 夏',
    targetScope: 'single',
    params: [
      {
        key: 'season',
        label: '目标季节',
        type: 'select',
        defaultValue: 'autumn',
        required: true,
        options: [
          { label: '秋天', value: 'autumn' },
          { label: '冬天', value: 'winter' },
          { label: '春天', value: 'spring' },
          { label: '夏天', value: 'summer' },
        ],
      },
    ],
    previewLua: 'TheWorld:PushEvent("ms_setseason", "autumn")',
    buildLua: (values) => {
      const season = asString(values.season) || 'autumn'
      const label = SEASON_LABELS[season] ?? season
      return `TheWorld:PushEvent("ms_setseason",${luaQuote(season)});print("已切换季节为${label}")`
    },
  },
  {
    id: 'world-rain-start',
    name: '开始下雨',
    slashKeywords: ['下雨', '雨', 'rain', 'xy'],
    category: 'world',
    description: '强制当前世界开始降雨（冬季为降雪）',
    targetScope: 'single',
    params: [],
    previewLua: 'TheWorld:PushEvent("ms_forceprecipitation", true)',
    buildLua: () => 'TheWorld:PushEvent("ms_forceprecipitation",true);print("已开始降雨/降雪")',
  },
  {
    id: 'world-rain-stop',
    name: '停止下雨',
    slashKeywords: ['停雨', '晴天', '雨停', 'stoprain', 'ty'],
    category: 'world',
    description: '强制停止当前世界的降雨或降雪',
    targetScope: 'single',
    params: [],
    previewLua: 'TheWorld:PushEvent("ms_forceprecipitation", false)',
    buildLua: () => 'TheWorld:PushEvent("ms_forceprecipitation",false);print("已停止降雨/降雪")',
  },
  {
    id: 'world-full-moon',
    name: '切换为满月',
    slashKeywords: ['满月', '月圆', '月相', 'fullmoon', 'my'],
    category: 'world',
    description: '将月相强制切换为满月',
    targetScope: 'single',
    params: [],
    previewLua: 'TheWorld:PushEvent("ms_setmoonphase", {moonphase="full"})',
    buildLua: () => 'TheWorld:PushEvent("ms_setmoonphase",{moonphase="full"});print("已切换为满月")',
  },
  {
    id: 'world-count-ents',
    name: '统计世界实体总数',
    slashKeywords: ['实体', '数量', '卡顿', 'count', 'ents'],
    category: 'world',
    description: '统计当前世界加载的实体总数，用于排查实体过多导致的卡顿',
    targetScope: 'single',
    params: [],
    previewLua: 'count Ents',
    buildLua: () => 'local _c=0;for _ in pairs(Ents) do _c=_c+1 end;print("当前世界实体总数："..tostring(_c))',
  },

  // ── 玩家辅助 ──────────────────────────────────────────────────────────
  {
    id: 'player-list-online',
    name: '查看当前在线玩家',
    slashKeywords: ['玩家', '在线', '列表', '谁在', 'list', 'players', 'zx'],
    category: 'player',
    description: '列出当前世界中的所有在线玩家昵称、角色与 ID',
    targetScope: 'all_capable',
    params: [],
    previewLua: 'AllPlayers list',
    buildLua: () => (
      'if #AllPlayers==0 then print("当前世界没有在线玩家") else '
      + 'local _t={} for _,_p in ipairs(AllPlayers) do '
      + 'local _st=_p:HasTag("playerghost") and "幽灵" or "存活";'
      + '_t[#_t+1]=tostring(_p.name).." ("..tostring(_p.prefab)..", ".._st..", "..tostring(_p.userid)..")" end;'
      + 'print("在线 "..tostring(#AllPlayers).." 人："..table.concat(_t,"；")) end'
    ),
  },
  {
    id: 'player-revive-one',
    name: '复活指定玩家',
    slashKeywords: ['复活', '重生', '拉起来', 'revive', 'respawn', 'fh', 'cs'],
    category: 'player',
    description: '将指定幽灵状态玩家原地复活',
    targetScope: 'player',
    params: [
      { key: 'player', label: '目标玩家', type: 'player', placeholder: '选择在线玩家或输入 KU_...', required: true },
    ],
    previewLua: 'player:PushEvent("respawnfromghost")',
    buildLua: (values) => {
      const target = asString(values.player)
      return (
        `${buildFindPlayerSnippet(luaQuote(target))}`
        + 'if not _p then error("BSP_USER:未在当前世界找到该玩家，请确认玩家在线并选择了正确世界") end;'
        + 'if not _p:HasTag("playerghost") then error("BSP_USER:玩家 "..tostring(_p.name).." 当前不是幽灵状态，无需复活") end;'
        + '_p:PushEvent("respawnfromghost");print("已复活玩家："..tostring(_p.name))'
      )
    },
  },
  {
    id: 'player-revive-all',
    name: '复活全部玩家',
    slashKeywords: ['全员复活', '全部复活', '复活', '重生', 'reviveall', 'qyfh'],
    category: 'player',
    description: '复活当前（或全部）世界中所有处于幽灵状态的玩家',
    targetScope: 'all_capable',
    params: [],
    previewLua: 'for _,p in ipairs(AllPlayers) do respawnfromghost end',
    buildLua: () => (
      'local _n=0;for _,_p in ipairs(AllPlayers) do if _p:HasTag("playerghost") then _p:PushEvent("respawnfromghost");_n=_n+1 end end;'
      + 'if _n==0 then print("当前世界没有需要复活的玩家") else print("已复活 "..tostring(_n).." 名玩家") end'
    ),
  },
  {
    id: 'player-heal-one',
    name: '恢复指定玩家三维',
    slashKeywords: ['回血', '回满', '三维', '补血', '理智', '饱食', 'heal', 'hx'],
    category: 'player',
    description: '将指定玩家的血量、饱食度与理智值恢复至 100%',
    targetScope: 'player',
    params: [
      { key: 'player', label: '目标玩家', type: 'player', placeholder: '选择在线玩家或输入 KU_...', required: true },
    ],
    previewLua: 'health/hunger/sanity SetPercent(1)',
    buildLua: (values) => {
      const target = asString(values.player)
      return (
        `${buildFindPlayerSnippet(luaQuote(target))}`
        + 'if not _p then error("BSP_USER:未在当前世界找到该玩家") end;'
        + 'if _p:HasTag("playerghost") then error("BSP_USER:玩家 "..tostring(_p.name).." 已死亡，请先复活") end;'
        + 'if _p.components.health then _p.components.health:SetPercent(1) end;'
        + 'if _p.components.hunger then _p.components.hunger:SetPercent(1) end;'
        + 'if _p.components.sanity then _p.components.sanity:SetPercent(1) end;'
        + 'print("已回满 "..tostring(_p.name).." 的血量、饱食与理智")'
      )
    },
  },
  {
    id: 'player-heal-all',
    name: '全员回满三维',
    slashKeywords: ['全员回血', '全员三维', '全部回满', 'healall', 'qyhx'],
    category: 'player',
    description: '将当前世界所有存活玩家的血量、饱食度与理智恢复至满值',
    targetScope: 'all_capable',
    params: [],
    previewLua: 'AllPlayers SetPercent(1)',
    buildLua: () => (
      'local _n=0;for _,_p in ipairs(AllPlayers) do if not _p:HasTag("playerghost") then '
      + 'if _p.components.health then _p.components.health:SetPercent(1) end;'
      + 'if _p.components.hunger then _p.components.hunger:SetPercent(1) end;'
      + 'if _p.components.sanity then _p.components.sanity:SetPercent(1) end;_n=_n+1 end end;'
      + 'print("已为 "..tostring(_n).." 名存活玩家回满三维")'
    ),
  },
  {
    id: 'player-godmode-on',
    name: '开启指定玩家上帝模式',
    slashKeywords: ['上帝', '无敌', '开启无敌', 'god', 'godmode', 'sdms'],
    category: 'player',
    description: '使指定玩家免疫伤害、不掉血、不饿不掉理智（再次关闭可恢复）',
    targetScope: 'player',
    params: [
      { key: 'player', label: '目标玩家', type: 'player', placeholder: '选择在线玩家或输入 KU_...', required: true },
    ],
    previewLua: 'c_godmode(player)',
    buildLua: (values) => {
      const target = asString(values.player)
      return (
        `${buildFindPlayerSnippet(luaQuote(target))}`
        + 'if not _p then error("BSP_USER:未在当前世界找到该玩家") end;'
        + 'if _p:HasTag("playerghost") then error("BSP_USER:玩家当前为幽灵状态，请先复活") end;'
        + 'if _p.components.health then _p.components.health:SetInvincible(true);_p.components.health:SetPercent(1) end;'
        + 'if _p.components.hunger then _p.components.hunger:SetPercent(1);_p.components.hunger:Pause() end;'
        + 'if _p.components.sanity then _p.components.sanity:SetPercent(1);_p.components.sanity.ignore=true end;'
        + 'print("已为 "..tostring(_p.name).." 开启上帝模式")'
      )
    },
  },
  {
    id: 'player-godmode-off',
    name: '关闭指定玩家上帝模式',
    slashKeywords: ['关闭上帝', '取消无敌', '关闭无敌', 'ungod', 'gbgd'],
    category: 'player',
    description: '关闭指定玩家的上帝模式，恢复正常掉血与消耗',
    targetScope: 'player',
    params: [
      { key: 'player', label: '目标玩家', type: 'player', placeholder: '选择在线玩家或输入 KU_...', required: true },
    ],
    previewLua: 'disable invincible',
    buildLua: (values) => {
      const target = asString(values.player)
      return (
        `${buildFindPlayerSnippet(luaQuote(target))}`
        + 'if not _p then error("BSP_USER:未在当前世界找到该玩家") end;'
        + 'if _p.components.health then _p.components.health:SetInvincible(false) end;'
        + 'if _p.components.hunger then _p.components.hunger:Resume() end;'
        + 'if _p.components.sanity then _p.components.sanity.ignore=false end;'
        + 'print("已为 "..tostring(_p.name).." 关闭上帝模式")'
      )
    },
  },
  {
    id: 'player-speed',
    name: '设置指定玩家移速倍率',
    slashKeywords: ['移速', '加速', '跑步', '速度', 'speed', 'ys'],
    category: 'player',
    description: '调整玩家移动速度倍率（1 为原速，建议 1~4）',
    targetScope: 'player',
    params: [
      { key: 'player', label: '目标玩家', type: 'player', placeholder: '选择在线玩家或输入 KU_...', required: true },
      { key: 'multiplier', label: '移速倍率', type: 'number', defaultValue: 1.5, min: 0.5, max: 6, step: 0.1, required: true },
    ],
    previewLua: 'player.components.locomotor:SetExternalSpeedMultiplier(...)',
    buildLua: (values) => {
      const target = asString(values.player)
      const mult = asFloat(values.multiplier, 1.5, 0.5, 6)
      return (
        `${buildFindPlayerSnippet(luaQuote(target))}`
        + 'if not _p then error("BSP_USER:未在当前世界找到该玩家") end;'
        + 'if not _p.components.locomotor then error("BSP_USER:无法调整该玩家的移动速度") end;'
        + `if ${mult}==1 then _p.components.locomotor:RemoveExternalSpeedMultiplier(_p,"bsp_speed") `
        + `else _p.components.locomotor:SetExternalSpeedMultiplier(_p,"bsp_speed",${mult}) end;`
        + `print("已将 "..tostring(_p.name).." 移速倍率设为 ${mult} 倍")`
      )
    },
  },
  {
    id: 'player-teleport',
    name: '传送玩家 A 到玩家 B',
    slashKeywords: ['传送', '拉人', '瞬移', 'teleport', 'tp', 'cs'],
    category: 'player',
    description: '将同一世界中的玩家 A 瞬间传送至玩家 B 身边',
    targetScope: 'player',
    params: [
      { key: 'fromPlayer', label: '要移动的玩家', type: 'player', placeholder: '选择玩家 A', required: true },
      { key: 'toPlayer', label: '目标位置玩家', type: 'player', placeholder: '选择玩家 B', required: true },
    ],
    previewLua: 'a.Physics:Teleport(b.Transform:GetWorldPosition())',
    buildLua: (values) => {
      const fromTarget = asString(values.fromPlayer)
      const toTarget = asString(values.toPlayer)
      return (
        `${buildFindPlayerSnippet(luaQuote(fromTarget), '_a')}`
        + `${buildFindPlayerSnippet(luaQuote(toTarget), '_b')}`
        + 'if not _a then error("BSP_USER:未在当前世界找到要移动的玩家") end;'
        + 'if not _b then error("BSP_USER:未在当前世界找到目标位置玩家（两人需在同一世界）") end;'
        + 'local _x,_y,_z=_b.Transform:GetWorldPosition();'
        + 'if _a.Physics then _a.Physics:Teleport(_x,_y,_z) else _a.Transform:SetPosition(_x,_y,_z) end;'
        + 'print("已将 "..tostring(_a.name).." 传送到 "..tostring(_b.name).." 身边")'
      )
    },
  },
  {
    id: 'player-reselect-char',
    name: '让玩家重新选角色',
    slashKeywords: ['重选', '换人', '换角色', 'despawn', 'zxjs'],
    category: 'player',
    description: '移除玩家当前角色并送回选人界面（背包物品会掉落在原地）',
    targetScope: 'player',
    dangerous: true,
    dangerConfirmText: '该玩家会被送回选人界面，当前身上的物品可能掉落在原地。',
    params: [
      { key: 'player', label: '目标玩家', type: 'player', placeholder: '选择在线玩家或输入 KU_...', required: true },
    ],
    previewLua: 'c_despawn(player)',
    buildLua: (values) => {
      const target = asString(values.player)
      return (
        `${buildFindPlayerSnippet(luaQuote(target))}`
        + 'if not _p then error("BSP_USER:未在当前世界找到该玩家") end;'
        + 'local _nm=tostring(_p.name);c_despawn(_p);print("已将 ".._nm.." 送回选人界面")'
      )
    },
  },
  {
    id: 'player-clear-inv',
    name: '清空指定玩家背包',
    slashKeywords: ['清空背包', '删背包', 'clearinv'],
    category: 'player',
    description: '永久删除该玩家物品栏内的全部物品（不含已穿戴装备）',
    targetScope: 'player',
    dangerous: true,
    dangerConfirmText: '会永久删除该玩家物品栏内的全部物品且无法撤销，请确认！',
    params: [
      { key: 'player', label: '目标玩家', type: 'player', placeholder: '选择在线玩家或输入 KU_...', required: true },
    ],
    previewLua: 'player.components.inventory:ForEachItemSlot(...)',
    buildLua: (values) => {
      const target = asString(values.player)
      return (
        `${buildFindPlayerSnippet(luaQuote(target))}`
        + 'if not _p or not _p.components.inventory then error("BSP_USER:未找到该玩家或背包不可用") end;'
        + 'local _c=0;local _inv=_p.components.inventory;'
        + 'for _i=1,_inv.maxslots do local _it=_inv.itemslots[_i];if _it then _inv:RemoveItemBySlot(_i,true);_it:Remove();_c=_c+1 end end;'
        + 'print("已清空 "..tostring(_p.name).." 背包中的 "..tostring(_c).." 格物品")'
      )
    },
  },

  // ── 物资与生成 ──────────────────────────────────────────────────────────
  {
    id: 'item-give-player',
    name: '给指定玩家发放物品',
    slashKeywords: ['物品', '刷物品', '发放', '给予', '刷', 'give', 'wp', 'swp'],
    category: 'items',
    description: '支持打中文检索常用物资或直接输入 Mod 代码，自动放入玩家背包（不可拾取的掉在脚下）',
    targetScope: 'player',
    params: [
      { key: 'player', label: '接收玩家', type: 'player', placeholder: '选择在线玩家或输入 KU_...', required: true },
      { key: 'prefab', label: '物品代码', type: 'prefab', placeholder: '输入中文（如齿轮）或英文代码', required: true },
      { key: 'count', label: '数量', type: 'number', defaultValue: 1, min: 1, max: 200, step: 1, required: true },
    ],
    previewLua: 'SpawnPrefab(code) → inventory:GiveItem',
    buildLua: (values) => {
      const target = asString(values.player)
      const prefab = asString(values.prefab).toLowerCase()
      const count = asInt(values.count, 1, 1, 200)
      return (
        `${buildFindPlayerSnippet(luaQuote(target))}`
        + 'if not _p then error("BSP_USER:未在当前世界找到该玩家，请确认玩家在线并选择了正确世界") end;'
        + `local _k=${luaQuote(prefab)};local _n=${count};local _first=SpawnPrefab(_k);`
        + 'if not _first then error("BSP_USER:物品代码 \\"".._k.."\\" 不存在，请检查拼写或确认对应 Mod 已启用") end;'
        + 'local _st=_first.components and _first.components.stackable;local _given=0;'
        + 'if _st then local _mx=_st.maxsize or 40;local _rem=_n;while _rem>0 do '
        + 'local _it=_first or SpawnPrefab(_k);_first=nil;if not _it then break end;'
        + 'local _tk=math.min(_rem,_mx);if _it.components and _it.components.stackable then _it.components.stackable:SetStackSize(_tk) end;'
        + 'if _p.components.inventory and _it.components and _it.components.inventoryitem then _p.components.inventory:GiveItem(_it) '
        + 'else local _x,_y,_z=_p.Transform:GetWorldPosition();_it.Transform:SetPosition(_x,_y,_z) end;'
        + '_rem=_rem-_tk;_given=_given+_tk end '
        + 'else for _i=1,_n do local _it=_first or SpawnPrefab(_k);_first=nil;if not _it then break end;'
        + 'if _p.components.inventory and _it.components and _it.components.inventoryitem then _p.components.inventory:GiveItem(_it) '
        + 'else local _x,_y,_z=_p.Transform:GetWorldPosition();_it.Transform:SetPosition(_x,_y,_z) end;'
        + '_given=_given+1 end end;'
        + 'print("已向 "..tostring(_p.name).." 发放 ".._k.." ×"..tostring(_given))'
      )
    },
  },
  {
    id: 'item-give-all',
    name: '给全员发放物品',
    slashKeywords: ['全员物品', '全员发放', '每人发', 'giveall'],
    category: 'items',
    description: '向当前（或全部）世界每位在线玩家发放指定物品',
    targetScope: 'all_capable',
    params: [
      { key: 'prefab', label: '物品代码', type: 'prefab', placeholder: '输入中文（如肉丸）或英文代码', required: true },
      { key: 'count', label: '每人数量', type: 'number', defaultValue: 1, min: 1, max: 100, step: 1, required: true },
    ],
    previewLua: 'AllPlayers GiveItem(prefab, count)',
    buildLua: (values) => {
      const prefab = asString(values.prefab).toLowerCase()
      const count = asInt(values.count, 1, 1, 100)
      return (
        'if #AllPlayers==0 then error("BSP_USER:当前世界没有在线玩家") end;'
        + `local _k=${luaQuote(prefab)};local _n=${count};local _chk=SpawnPrefab(_k);`
        + 'if not _chk then error("BSP_USER:物品代码 \\"".._k.."\\" 不存在，请检查拼写") end;'
        + 'local _isStack=_chk.components and _chk.components.stackable~=nil;local _mx=_isStack and (_chk.components.stackable.maxsize or 40) or 1;_chk:Remove();'
        + 'local _pc=0;for _,_p in ipairs(AllPlayers) do if _p.components.inventory then '
        + 'if _isStack then local _rem=_n;while _rem>0 do local _it=SpawnPrefab(_k);if not _it then break end;'
        + 'local _tk=math.min(_rem,_mx);_it.components.stackable:SetStackSize(_tk);_p.components.inventory:GiveItem(_it);_rem=_rem-_tk end '
        + 'else for _i=1,_n do local _it=SpawnPrefab(_k);if not _it then break end;_p.components.inventory:GiveItem(_it) end end;_pc=_pc+1 end end;'
        + 'print("已向 "..tostring(_pc).." 名玩家各发放 ".._k.." ×"..tostring(_n))'
      )
    },
  },
  {
    id: 'item-spawn-near-player',
    name: '在玩家附近生成生物/建筑',
    slashKeywords: ['生成', '召唤', '刷怪', 'boss', 'spawn', 'sc', 'zh'],
    category: 'items',
    description: '在指定玩家脚下生成生物、Boss 或建筑设施（支持中文检索或 Mod 代码）',
    targetScope: 'player',
    params: [
      { key: 'player', label: '目标玩家', type: 'player', placeholder: '选择在线玩家或输入 KU_...', required: true },
      { key: 'prefab', label: '生物/建筑代码', type: 'prefab', placeholder: '输入中文（如巨鹿、烹饪锅）或代码', required: true },
      { key: 'count', label: '数量', type: 'number', defaultValue: 1, min: 1, max: 30, step: 1, required: true },
    ],
    previewLua: 'SpawnPrefab(code).Transform:SetPosition(x, y, z)',
    buildLua: (values) => {
      const target = asString(values.player)
      const prefab = asString(values.prefab).toLowerCase()
      const count = asInt(values.count, 1, 1, 30)
      return (
        `${buildFindPlayerSnippet(luaQuote(target))}`
        + 'if not _p then error("BSP_USER:未在当前世界找到该玩家") end;'
        + `local _k=${luaQuote(prefab)};local _n=${count};local _x,_y,_z=_p.Transform:GetWorldPosition();local _ok=0;`
        + 'for _i=1,_n do local _e=SpawnPrefab(_k);if not _e then '
        + 'if _i==1 then error("BSP_USER:代码 \\"".._k.."\\" 不存在，请检查拼写或确认 Mod 已启用") end break end;'
        + '_e.Transform:SetPosition(_x+math.random(-2,2),_y,_z+math.random(-2,2));_ok=_ok+1 end;'
        + 'print("已在 "..tostring(_p.name).." 附近生成 ".._k.." ×"..tostring(_ok))'
      )
    },
  },
  {
    id: 'player-creative-on',
    name: '开启全科技免费制作',
    slashKeywords: ['全科技', '创造', '免费建造', 'creative', 'qkj'],
    category: 'items',
    description: '开启指定玩家的创造模式（解锁所有配方且无需材料制作）',
    targetScope: 'player',
    params: [
      { key: 'player', label: '目标玩家', type: 'player', placeholder: '选择在线玩家或输入 KU_...', required: true },
    ],
    previewLua: 'player.components.builder:GiveAllRecipes()',
    buildLua: (values) => {
      const target = asString(values.player)
      return (
        `${buildFindPlayerSnippet(luaQuote(target))}`
        + 'if not _p or not _p.components.builder then error("BSP_USER:未在当前世界找到该玩家") end;'
        + 'if not _p.components.builder.freebuildmode then _p.components.builder:GiveAllRecipes() end;'
        + 'print("已为 "..tostring(_p.name).." 开启全科技免费制作")'
      )
    },
  },
  {
    id: 'player-creative-off',
    name: '关闭全科技免费制作',
    slashKeywords: ['关闭创造', '关闭全科技', 'uncreative', 'gbcz'],
    category: 'items',
    description: '关闭指定玩家的免费建造模式，恢复正常消耗材料',
    targetScope: 'player',
    params: [
      { key: 'player', label: '目标玩家', type: 'player', placeholder: '选择在线玩家或输入 KU_...', required: true },
    ],
    previewLua: 'builder:GiveAllRecipes() toggle off',
    buildLua: (values) => {
      const target = asString(values.player)
      return (
        `${buildFindPlayerSnippet(luaQuote(target))}`
        + 'if not _p or not _p.components.builder then error("BSP_USER:未在当前世界找到该玩家") end;'
        + 'if _p.components.builder.freebuildmode then _p.components.builder:GiveAllRecipes() end;'
        + 'print("已为 "..tostring(_p.name).." 关闭全科技免费制作")'
      )
    },
  },

  // ── 地图与清理 ──────────────────────────────────────────────────────────
  {
    id: 'world-count-prefab',
    name: '统计指定物品/生物数量',
    slashKeywords: ['统计', '查数量', '多少', 'countprefab', 'tj'],
    category: 'cleanup',
    description: '统计当前世界中某个物品、建筑或生物的总数',
    targetScope: 'all_capable',
    params: [
      { key: 'prefab', label: '物品/生物代码', type: 'prefab', placeholder: '输入中文（如巨鹿、草）或代码', required: true },
    ],
    previewLua: 'c_countprefabs(code)',
    buildLua: (values) => {
      const prefab = asString(values.prefab).toLowerCase()
      return (
        `local _k=${luaQuote(prefab)};local _c=0;`
        + 'for _,_e in pairs(Ents) do if _e.prefab==_k then _c=_c+1 end end;'
        + 'print("当前世界共有 ".._k.."："..tostring(_c).." 个")'
      )
    },
  },
  {
    id: 'world-remove-prefab',
    name: '清理地面指定物品',
    slashKeywords: ['清理', '清除', '删除物品', 'remove', 'clean', 'ql'],
    category: 'cleanup',
    description: '移除地面上所有指定代码的对象（不会删除玩家背包里的物品）',
    targetScope: 'all_capable',
    dangerous: true,
    dangerConfirmText: '将永久删除当前世界地面上所有该代码的对象（不可撤销），建议先保存存档！',
    params: [
      { key: 'prefab', label: '要清理的代码', type: 'prefab', placeholder: '输入中文（如腐烂物、灰烬）或代码', required: true },
    ],
    previewLua: 'Ents remove ground prefab',
    buildLua: (values) => {
      const prefab = asString(values.prefab).toLowerCase()
      return (
        `local _k=${luaQuote(prefab)};local _c=0;local _rm={};`
        + 'for _,_e in pairs(Ents) do if _e.prefab==_k and not _e:HasTag("player") then '
        + 'local _inInv=_e.components and _e.components.inventoryitem and _e.components.inventoryitem:GetGrandOwner();'
        + 'if not _inInv then _rm[#_rm+1]=_e end end end;'
        + 'for _,_e in ipairs(_rm) do _e:Remove();_c=_c+1 end;'
        + 'print("已清理地面 ".._k.."："..tostring(_c).." 个")'
      )
    },
  },
  {
    id: 'world-clean-trash',
    name: '一键清理常见地面垃圾',
    slashKeywords: ['垃圾', '一键清理', '卡顿清理', '清垃圾', 'trash', 'cleantrash', 'lj'],
    category: 'cleanup',
    description: '清理地面上散落的腐烂物、臭鸡蛋、灰烬与灰尘等无主杂物（保留背包与箱子内物品）',
    targetScope: 'all_capable',
    dangerous: true,
    dangerConfirmText: '将清理地面无主的腐烂物、臭鸡蛋、灰烬与种子残渣，不会动背包和箱子里的物品。',
    params: [],
    previewLua: 'clean ground spoiled_food/rottenegg/ash',
    buildLua: () => (
      'local _set={spoiled_food=true,rottenegg=true,ash=true,spoiled_fish=true,spoiled_fish_small=true,fertilizer=false};'
      + 'local _rm={};for _,_e in pairs(Ents) do if _set[_e.prefab] then '
      + 'local _own=_e.components and _e.components.inventoryitem and _e.components.inventoryitem:GetGrandOwner();'
      + 'if not _own then _rm[#_rm+1]=_e end end end;'
      + 'for _,_e in ipairs(_rm) do _e:Remove() end;'
      + 'print("已清理地面常见垃圾 "..tostring(#_rm).." 个")'
    ),
  },
  {
    id: 'world-regrowth-pulse',
    name: '强制触发资源再生检查',
    slashKeywords: ['再生', '刷新资源', 'regrowth', 'zs'],
    category: 'cleanup',
    description: '触发一次世界可再生资源管理器（草、树枝、浆果等）的再生检查',
    targetScope: 'all_capable',
    params: [],
    previewLua: 'TheWorld.components.regrowthmanager:LongUpdate(480)',
    buildLua: () => (
      'local _m=TheWorld and TheWorld.components and TheWorld.components.regrowthmanager;'
      + 'if not _m or not _m.LongUpdate then error("BSP_USER:当前世界未启用资源再生组件") end;'
      + '_m:LongUpdate(480);print("已触发一次资源再生推进（相当于 1 天）")'
    ),
  },

  // ── 房管与公告 ──────────────────────────────────────────────────────────
  {
    id: 'admin-announce',
    name: '发送全服公告',
    slashKeywords: ['公告', '喊话', '通知', '广播', 'announce', 'gg', 'hh'],
    category: 'admin',
    description: '在游戏顶部向全体在线玩家展示一条系统公告',
    targetScope: 'single',
    params: [
      {
        key: 'message',
        label: '公告内容',
        type: 'textarea',
        maxLength: 500,
        allowEmoji: true,
        fullWidth: true,
        placeholder: '输入要显示给全体在线玩家的公告内容…',
        required: true,
      },
    ],
    previewLua: 'TheNet:Announce("...")',
    buildLua: (values) => {
      const message = asString(values.message)
      return `TheNet:Announce(${luaQuote(message)});print("已发送全服公告："..${luaQuote(message)})`
    },
  },
  {
    id: 'admin-server-info',
    name: '查看世界概况与性能',
    slashKeywords: ['概况', '性能', '信息', '人数', 'info', 'fps'],
    category: 'admin',
    description: '快速输出当前世界人数、实体数、天数与季节摘要',
    targetScope: 'all_capable',
    params: [],
    previewLua: 'players / ents / day / season',
    buildLua: () => (
      'local _c=0;for _ in pairs(Ents) do _c=_c+1 end;'
      + 'local _s=TheWorld and TheWorld.state;'
      + 'local _sn={autumn="秋天",winter="冬天",spring="春天",summer="夏天"};'
      + 'print("在线 "..tostring(#AllPlayers).." 人 · 实体 "..tostring(_c)..(_s and (" · 第 "..tostring((_s.cycles or 0)+1).." 天 "..(_sn[_s.season] or tostring(_s.season))) or ""))'
    ),
  },
  {
    id: 'admin-kick-player',
    name: '踢出指定玩家',
    slashKeywords: ['踢人', '踢出', 'kick', 'tr'],
    category: 'admin',
    description: '将指定玩家踢出当前房间（不会拉黑，对方可重新进入）',
    targetScope: 'player',
    dangerous: true,
    dangerConfirmText: '确定将该玩家踢出房间吗？如需永久封禁请前往「玩家」页面操作。',
    params: [
      { key: 'player', label: '目标玩家', type: 'player', placeholder: '选择在线玩家或输入 KU_...', required: true },
    ],
    previewLua: 'TheNet:Kick(player.userid)',
    buildLua: (values) => {
      const target = asString(values.player)
      return (
        `${buildFindPlayerSnippet(luaQuote(target))}`
        + 'if not _p then error("BSP_USER:未在当前世界找到该玩家") end;'
        + 'local _nm=tostring(_p.name);TheNet:Kick(_p.userid);print("已发出踢出指令：".._nm)'
      )
    },
  },
]

const COMMAND_MAP = new Map(CONSOLE_COMMANDS.map(cmd => [cmd.id, cmd]))

export function findConsoleCommandById(id: string): ConsoleCommandDef | undefined {
  return COMMAND_MAP.get(id)
}

export function searchConsoleCommands(
  query: string,
  category: ConsoleCommandFilterCategory = 'all',
  favorites: readonly ConsoleFavoriteItem[] = [],
): ConsoleCommandDef[] {
  const normalized = query.trim().toLowerCase()
  const favBuiltinIds = new Set(
    favorites.filter((item): item is ConsoleFavoriteBuiltin => item.kind === 'builtin').map(item => item.commandId),
  )
  return CONSOLE_COMMANDS.filter((cmd) => {
    if (category === 'favorites') {
      if (!favBuiltinIds.has(cmd.id)) return false
    }
    else if (category !== 'all' && cmd.category !== category) {
      return false
    }
    if (!normalized) return true
    return cmd.name.toLowerCase().includes(normalized)
      || cmd.description.toLowerCase().includes(normalized)
      || cmd.previewLua.toLowerCase().includes(normalized)
      || cmd.slashKeywords.some(kw => kw.toLowerCase().includes(normalized))
  })
}

/**
 * 识别 `/` 斜杠输入并按匹配度筛选联想指令（包含内置指令与本地「我的常用」）。
 */
export function filterSlashCommands(
  input: string,
  favorites: readonly ConsoleFavoriteItem[] = [],
): SlashCommandSuggestion[] {
  if (!input.startsWith('/')) {
    return []
  }
  const keyword = input.slice(1).trim().toLowerCase()
  const favBuiltinIds = new Set(
    favorites.filter((item): item is ConsoleFavoriteBuiltin => item.kind === 'builtin').map(item => item.commandId),
  )
  const customFavs = favorites.filter((item): item is ConsoleFavoriteCustom => item.kind === 'custom')

  const scored: Array<{ score: number, item: SlashCommandSuggestion }> = []

  for (const fav of customFavs) {
    const matchName = !keyword || fav.name.toLowerCase().includes(keyword)
    const matchDesc = !keyword || fav.description.toLowerCase().includes(keyword)
    const matchCmd = !keyword || fav.command.toLowerCase().includes(keyword)
    if (matchName || matchDesc || matchCmd) {
      const score = !keyword ? 15 : fav.name.toLowerCase().startsWith(keyword) ? 10 : matchName ? 20 : 40
      scored.push({
        score,
        item: {
          key: `custom:${fav.id}`,
          kind: 'custom',
          title: fav.name,
          subtitle: fav.description || fav.command,
          categoryLabel: '我的常用',
          dangerous: isDangerousRawCommand(fav.command),
          hasParams: false,
          isFavorite: true,
          customCommand: fav.command,
        },
      })
    }
  }

  for (const cmd of CONSOLE_COMMANDS) {
    const isFav = favBuiltinIds.has(cmd.id)
    if (!keyword) {
      scored.push({
        score: isFav ? 5 : 30,
        item: {
          key: `builtin:${cmd.id}`,
          kind: 'builtin',
          title: cmd.name,
          subtitle: cmd.description,
          categoryLabel: consoleCommandCategoryLabel(cmd.category),
          dangerous: cmd.dangerous,
          hasParams: cmd.params.length > 0,
          isFavorite: isFav,
          commandId: cmd.id,
          commandDef: cmd,
        },
      })
      continue
    }
    const nameLower = cmd.name.toLowerCase()
    const kwExact = cmd.slashKeywords.some(kw => kw.toLowerCase() === keyword)
    const kwPrefix = cmd.slashKeywords.some(kw => kw.toLowerCase().startsWith(keyword))
    const kwHit = cmd.slashKeywords.some(kw => kw.toLowerCase().includes(keyword))
    const nameHit = nameLower.includes(keyword)
    const descHit = cmd.description.toLowerCase().includes(keyword)
    const luaHit = cmd.previewLua.toLowerCase().includes(keyword)
    if (!kwHit && !nameHit && !descHit && !luaHit) {
      continue
    }
    let score = 50
    if (kwExact) score = 1
    else if (nameLower.startsWith(keyword)) score = 3
    else if (kwPrefix) score = 6
    else if (nameHit) score = 12
    else if (kwHit) score = 18
    else if (luaHit) score = 28
    if (isFav) score -= 0.5
    scored.push({
      score,
      item: {
        key: `builtin:${cmd.id}`,
        kind: 'builtin',
        title: cmd.name,
        subtitle: cmd.description,
        categoryLabel: consoleCommandCategoryLabel(cmd.category),
        dangerous: cmd.dangerous,
        hasParams: cmd.params.length > 0,
        isFavorite: isFav,
        commandId: cmd.id,
        commandDef: cmd,
      },
    })
  }

  return scored
    .sort((a, b) => a.score - b.score || a.item.title.localeCompare(b.item.title, 'zh-CN'))
    .slice(0, 12)
    .map(entry => entry.item)
}

export function buildCommandDisplayTitle(
  def: ConsoleCommandDef,
  values: Record<string, string | number>,
  playerNameMap: ReadonlyMap<string, string> = new Map(),
): string {
  const resolvePlayer = (raw: string | number | undefined) => {
    const key = asString(raw)
    if (!key) return ''
    return playerNameMap.get(key) ?? key
  }
  const resolvePrefab = (raw: string | number | undefined) => {
    const code = asString(raw)
    if (!code) return ''
    const dict = findDstPrefabByCode(code)
    return dict ? `${dict.label} (${code})` : code
  }

  if (def.id === 'item-give-player') {
    return `发放物品 · ${resolvePrefab(values.prefab)} ×${asInt(values.count, 1, 1, 200)} → ${resolvePlayer(values.player)}`
  }
  if (def.id === 'item-give-all') {
    return `全员发放 · ${resolvePrefab(values.prefab)} ×${asInt(values.count, 1, 1, 100)}`
  }
  if (def.id === 'item-spawn-near-player') {
    return `生成 · ${resolvePrefab(values.prefab)} ×${asInt(values.count, 1, 1, 30)} @ ${resolvePlayer(values.player)}`
  }
  if (def.id === 'player-teleport') {
    return `传送 · ${resolvePlayer(values.fromPlayer)} → ${resolvePlayer(values.toPlayer)}`
  }
  if (def.id === 'world-skip-days') {
    return `跳过 ${asInt(values.days, 1, 1, 30)} 天`
  }
  if (def.id === 'world-set-season') {
    const s = asString(values.season)
    return `切换季节 · ${SEASON_LABELS[s] ?? s}`
  }
  if (def.id === 'world-set-phase') {
    const p = asString(values.phase)
    return `切换时段 · ${PHASE_LABELS[p] ?? p}`
  }
  if (def.id === 'world-count-prefab' || def.id === 'world-remove-prefab') {
    return `${def.name} · ${resolvePrefab(values.prefab)}`
  }
  if (def.id === 'admin-announce') {
    const msg = asString(values.message)
    return `全服公告 · ${msg.length > 24 ? `${msg.slice(0, 24)}…` : msg}`
  }
  if (def.id === 'player-speed') {
    return `设置移速 · ${resolvePlayer(values.player)} ×${asFloat(values.multiplier, 1.5, 0.5, 6)}`
  }
  const singlePlayer = def.params.find(p => p.type === 'player')
  if (singlePlayer && def.params.length === 1) {
    const name = resolvePlayer(values[singlePlayer.key])
    return name ? `${def.name} · ${name}` : def.name
  }
  return def.name
}

const DANGEROUS_RAW_PATTERNS: readonly RegExp[] = [
  /\bc_(regenerateworld|regenerateshard|reset|shutdown|rollback)\s*\(/i,
  /\bTheNet\s*:\s*SendWorld(Rollback|Reset)RequestToServer\b/i,
  /\bShutdown\s*\(/i,
  /:\s*Remove\s*\(\s*\)/i,
]

export function isDangerousRawCommand(command: string): boolean {
  const trimmed = command.trim()
  if (!trimmed) return false
  return DANGEROUS_RAW_PATTERNS.some(pattern => pattern.test(trimmed))
}
