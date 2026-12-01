import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'
import { WORLD_PORTAL_RUNTIME } from './world-portal-runtime'

const { lua, lauxlib, lualib, to_luastring, to_jsstring } = createRequire(import.meta.url)('fengari')

function executeLua(source: string): string {
  const state = lauxlib.luaL_newstate()
  lualib.luaL_openlibs(state)
  try {
    const status = lauxlib.luaL_dostring(state, to_luastring(source))
    assert.equal(status, lua.LUA_OK, to_jsstring(lua.lua_tostring(state, -1)))
    return to_jsstring(lua.lua_tostring(state, -1))
  }
  finally {
    lua.lua_close(state)
  }
}

/** 模拟 DST 的 scripts/strict.lua：对 GLOBAL 读写未声明键直接抛致命错误，且 mod 沙盒不暴露 rawget/rawset/type/ipairs */
function buildDstStrictHarness(body: string): string {
  const encodedRuntime = JSON.stringify(WORLD_PORTAL_RUNTIME)
  return `
    local declared = {
      rawget = true,
      rawset = true,
      type = true,
      ipairs = true,
    }
    local game = {
      rawget = rawget,
      rawset = rawset,
      type = type,
      ipairs = ipairs,
    }
    local function declareGlobal(name, value)
      declared[name] = true
      rawset(game, name, value)
    end
    setmetatable(game, {
      __index = function(_, name)
        if not declared[name] then
          error("variable '" .. tostring(name) .. "' is not declared", 2)
        end
        return nil
      end,
      __newindex = function(tbl, name, value)
        if not declared[name] then
          error("assign to undeclared variable '" .. tostring(name) .. "'", 2)
        end
        rawset(tbl, name, value)
      end,
    })

    local simPostInits = {}
    local function runModMain(refreshPortals)
      local env = {
        GLOBAL = game,
        GetModConfigData = function(name, force)
          assert(name == "refresh_portals" and force == true)
          return refreshPortals
        end,
        AddSimPostInit = function(fn)
          simPostInits[#simPostInits + 1] = fn
        end,
      }
      local chunk = assert(load(${encodedRuntime}, "workshop-99999999999/modmain.lua", "t", env))
      chunk()
    end

    ${body}
  `
}

describe('world-portal-runtime (DST strict.lua 沙盒)', () => {
  it('在 strict.lua 保护的 GLOBAL 上加载与运行，不触发未声明全局变量错误', () => {
    const result = executeLua(buildDstStrictHarness(`
      local portalUpdateCalls = 0
      local worldUpdateCalls = 0
      declareGlobal("Shard_UpdatePortalState", function(portal)
        portalUpdateCalls = portalUpdateCalls + 1
      end)
      declareGlobal("Shard_UpdateWorldState", function()
        worldUpdateCalls = worldUpdateCalls + 1
      end)
      declareGlobal("Shard_IsWorldAvailable", function(id)
        return id == "2"
      end)

      local cancelledValidates = 0
      local cancelledDestCalls = 0
      local cancelledMigrator = {
        auto = false,
        linkedWorld = nil,
        SetDestinationWorld = function(self, world_id, permanent)
          cancelledDestCalls = cancelledDestCalls + 1
          self.linkedWorld = world_id
        end,
        ValidateAndPushEvents = function()
          cancelledValidates = cancelledValidates + 1
        end,
      }
      local cancelledPortal = { components = { worldmigrator = cancelledMigrator } }

      local clearedReason = nil
      local fixedValidates = 0
      local fixedMigrator = {
        auto = false,
        linkedWorld = "2",
        disabledsources = {
          HasModifier = function(self, inst, reason)
            return reason == "MISSINGSHARD" and clearedReason == nil
          end,
        },
        ClearDisabledWithReason = function(self, reason)
          clearedReason = reason
        end,
        ValidateAndPushEvents = function()
          fixedValidates = fixedValidates + 1
        end,
      }
      local fixedPortal = { components = { worldmigrator = fixedMigrator } }
      declareGlobal("ShardPortals", { cancelledPortal, fixedPortal })

      -- 连续加载两次，验证守卫幂等且严格模式下零报错
      runModMain(true)
      runModMain(true)
      for _, fn in ipairs(simPostInits) do fn() end

      -- 1) 已取消入口忽略非显式自动配对，放行面板显式配对(permanent=true)
      game.Shard_UpdatePortalState(cancelledPortal)
      assert(portalUpdateCalls == 0, "cancelled portal should bypass Shard_UpdatePortalState")
      cancelledMigrator:SetDestinationWorld("3")
      assert(cancelledMigrator.linkedWorld == nil and cancelledDestCalls == 0, "auto link should be blocked")
      cancelledMigrator:SetDestinationWorld("3", true)
      assert(cancelledMigrator.linkedWorld == "3" and cancelledDestCalls == 1, "explicit pairing should pass")

      -- 2) 固定入口的 MISSINGSHARD 已被清除，且全局钩子未重复叠加
      assert(clearedReason == "MISSINGSHARD", "fixed portal should clear MISSINGSHARD")
      game.Shard_UpdateWorldState("2", true)
      assert(worldUpdateCalls == 1, "Shard_UpdateWorldState should only be wrapped once")

      return tostring(cancelledValidates) .. "|" .. tostring(fixedValidates) .. "|" .. tostring(worldUpdateCalls)
    `))
    assert.equal(result, '2|1|1')
  })

  it('当 Shard 函数在 modmain 顶层尚未声明时也能安全延迟到 AddSimPostInit 安装', () => {
    const result = executeLua(buildDstStrictHarness(`
      runModMain(true)
      assert(rawget(game, "_bsp_portal_state_guarded") == nil)
      assert(rawget(game, "_bsp_world_state_guarded") == nil)

      local called = 0
      declareGlobal("Shard_UpdatePortalState", function() called = called + 1 end)
      declareGlobal("Shard_UpdateWorldState", function() called = called + 10 end)
      for _, fn in ipairs(simPostInits) do fn() end

      assert(rawget(game, "_bsp_portal_state_guarded") == true)
      assert(rawget(game, "_bsp_world_state_guarded") == true)
      game.Shard_UpdatePortalState({})
      game.Shard_UpdateWorldState()
      return tostring(called)
    `))
    assert.equal(result, '11')
  })

  it('refresh_portals 为 false 时提前退出且不接触 GLOBAL', () => {
    const result = executeLua(buildDstStrictHarness(`
      runModMain(false)
      assert(#simPostInits == 0)
      assert(rawget(game, "_bsp_portal_state_guarded") == nil)
      return "ok"
    `))
    assert.equal(result, 'ok')
  })
})
