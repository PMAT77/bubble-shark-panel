function checkToken(token: string): void {
  if (!/^[a-f0-9-]{36}$/.test(token)) throw new Error('保存观察标识无效')
}

/**
 * 保留 DST 原生 c_save 的分片同步。无人暂停时，自动存档组件排入模拟时间的任务不会执行，
 * 这里用静态计时器唤起已经排队且编号匹配的原生任务，保留引擎自己的落盘流程。
 */
export function buildSaveObserver(token: string, timeoutSec: number): string {
  checkToken(token)
  if (!Number.isInteger(timeoutSec) || timeoutSec < 1) throw new Error('保存观察时限无效')
  return `do
    local world, index = TheWorld, ShardGameIndex
    local previous = world._bsp_save_observer
    if previous then previous.cleanup() end
    local observer = { token = '${token}' }
    local original, wrapper = index.SaveCurrent
    world._bsp_save_observer = observer
    observer.cleanup = function()
      if index.SaveCurrent == wrapper then index.SaveCurrent = original end
      if world._bsp_save_observer == observer then world._bsp_save_observer = nil end
      if observer.wake then observer.wake:Cancel(); observer.wake = nil end
      if observer.expiry then observer.expiry:Cancel(); observer.expiry = nil end
    end
    wrapper = function(self, cb, shutdown)
      local snapshot = TheNet:GetCurrentSnapshot()
      observer.started = snapshot
      local owned = index.SaveCurrent == wrapper
      if owned then index.SaveCurrent = original end
      local ok, result = pcall(original, self, function(...)
        if world._bsp_save_observer == observer then
          print('BSPSAVED:${token}|'..tostring(world.meta.session_identifier)..'|'..tostring(snapshot))
        end
        if cb then cb(...) end
      end, shutdown)
      if owned and world._bsp_save_observer == observer then
        original = index.SaveCurrent
        index.SaveCurrent = wrapper
      end
      if not ok then error(result, 0) end
      return result
    end
    index.SaveCurrent = wrapper

    local function upvalue(fn, key)
      if type(fn) ~= 'function' or not (debug and debug.getupvalue) then return end
      local i = 1
      while true do
        local name, value = debug.getupvalue(fn, i)
        if name == key or not name then return value end
        i = i + 1
      end
    end
    observer.advance = function(target)
      if observer.target then return end
      observer.target = target
      local event = world.ismastershard and 'ms_save' or 'secondary_autosaverupdate'
      local listeners = world.event_listeners and world.event_listeners[event]
      local net = world.net
      local function promote(native, queued)
        observer.wake = nil
        if world._bsp_save_observer ~= observer or (observer.started and observer.started >= target) then return end
        local function retry()
          observer.wake = world:DoStaticTaskInTime(0.25, function() promote(native, queued) end)
        end
        if AllPlayers and #AllPlayers > 0 and not TheNet:IsServerPaused() then retry(); return end
        local current = TheNet:GetCurrentSnapshot()
        if type(current) ~= 'number' or current > target or (world.ismastershard and current ~= target) then return end
        local chosen
        local superseded = {}
        for id, task in pairs(queued) do
          local args = type(task) == 'table' and task.arg
          if type(id) == 'number' and args and task.fn == native and args[1] == net and args[2] == id then
            local snapshot = args[3]
            local sameSave = world.ismastershard and snapshot == nil or snapshot == target
            if sameSave and (not chosen or id > chosen) then chosen = id end
            if sameSave or (type(snapshot) == 'number' and snapshot < target) then superseded[id] = task end
          end
        end
        if not chosen then retry(); return end
        local snapshot = queued[chosen].arg[3]
        for id, task in pairs(superseded) do
          task:Cancel()
          if id ~= chosen then queued[id] = nil end
        end
        native(net, chosen, snapshot)
      end
      for _, callback in ipairs(listeners and listeners[net] or {}) do
        local schedule = upvalue(callback, 'ScheduleActualSave')
        local native = upvalue(schedule, 'DoActualSave')
        local queued = upvalue(schedule, '_savetasks')
        if type(native) == 'function' and type(queued) == 'table' then
          observer.wake = world:DoStaticTaskInTime(1, function() promote(native, queued) end)
          break
        end
      end
    end
    observer.expiry = world:DoStaticTaskInTime(${timeoutSec}, function()
      observer.expiry = nil
      observer.cleanup()
    end)
    print('BSPSAVEARM:${token}')
  end`.replace(/\s+/g, ' ').trim()
}

/** 只由主世界发起原生保存，其他分片使用它广播的目标快照号。 */
export function buildSaveTrigger(token: string): string {
  checkToken(token)
  return `do local o=TheWorld._bsp_save_observer; if o and o.token=='${token}' and not o.requested and TheWorld.ismastershard then o.requested=true; local snapshot=TheNet:GetCurrentSnapshot(); c_save(); print('BSPSAVESTART:${token}|'..tostring(snapshot)) end end`
}

export function buildSaveAdvance(token: string, snapshot: number): string {
  checkToken(token)
  if (!Number.isSafeInteger(snapshot) || snapshot < 1 || snapshot > 9999999999) throw new Error('保存目标快照无效')
  return `do local o=TheWorld._bsp_save_observer; if o and o.token=='${token}' then o.advance(${snapshot}) end end`
}

export function buildSaveCleanup(token: string): string {
  checkToken(token)
  return `do local o=TheWorld and TheWorld._bsp_save_observer; if o and o.token=='${token}' then o.cleanup() end end`
}
