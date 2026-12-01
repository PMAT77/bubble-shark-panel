/**
 * Runs inside DST, including when a save is loaded again in the same server process.
 *
 * DST protects GLOBAL (_G) with scripts/strict.lua: reading or writing any undeclared
 * global key via dot-indexing raises a fatal Lua error and disables the mod. Always use
 * rawget/rawset when probing or annotating GLOBAL.
 */
export const WORLD_PORTAL_RUNTIME = `if GetModConfigData("refresh_portals", true) ~= true then
    return
end

local game = GLOBAL
local rawget = game.rawget
local rawset = game.rawset
local type = game.type
local ipairs = game.ipairs

local function IsCancelled(migrator)
    return migrator and migrator.auto == false and migrator.linkedWorld == nil
end

local function ProtectPortal(portal)
    local migrator = portal and portal.components and portal.components.worldmigrator
    if migrator and not migrator._bsp_cancel_guarded and type(migrator.SetDestinationWorld) == "function" then
        local setDestinationWorld = migrator.SetDestinationWorld
        migrator.SetDestinationWorld = function(self, world_id, permanent)
            -- Explicit panel pairing passes permanent=true. DST's shard auto-link omits it.
            if IsCancelled(self) and permanent ~= true then
                if type(self.ValidateAndPushEvents) == "function" then
                    self:ValidateAndPushEvents()
                end
                return
            end
            return setDestinationWorld(self, world_id, permanent)
        end
        migrator._bsp_cancel_guarded = true
    end
end

local function RefreshLinkedPortals()
    local portals = rawget(game, "ShardPortals")
    local isWorldAvailable = rawget(game, "Shard_IsWorldAvailable")
    if type(portals) ~= "table" or type(isWorldAvailable) ~= "function" then
        return
    end
    for _, portal in ipairs(portals) do
        local migrator = portal and portal.components and portal.components.worldmigrator
        -- DST can mark fixed portals missing when an unrelated shard changes state.
        if migrator and not migrator.auto and migrator.linkedWorld ~= nil and isWorldAvailable(migrator.linkedWorld)
            and migrator.disabledsources and type(migrator.disabledsources.HasModifier) == "function"
            and migrator.disabledsources:HasModifier(portal, "MISSINGSHARD") then
            migrator:ClearDisabledWithReason("MISSINGSHARD")
            if type(migrator.ValidateAndPushEvents) == "function" then
                migrator:ValidateAndPushEvents()
            end
        end
    end
end

local function InstallPortalGuards()
    local updatePortalState = rawget(game, "Shard_UpdatePortalState")
    if type(updatePortalState) == "function" and not rawget(game, "_bsp_portal_state_guarded") then
        rawset(game, "Shard_UpdatePortalState", function(portal)
            ProtectPortal(portal)
            local migrator = portal and portal.components and portal.components.worldmigrator
            if IsCancelled(migrator) then
                if type(migrator.ValidateAndPushEvents) == "function" then
                    migrator:ValidateAndPushEvents()
                end
                return
            end
            return updatePortalState(portal)
        end)
        rawset(game, "_bsp_portal_state_guarded", true)
    end

    local updateWorldState = rawget(game, "Shard_UpdateWorldState")
    if type(updateWorldState) == "function" and not rawget(game, "_bsp_world_state_guarded") then
        rawset(game, "Shard_UpdateWorldState", function(...)
            local portals = rawget(game, "ShardPortals")
            if type(portals) == "table" then
                for _, portal in ipairs(portals) do
                    ProtectPortal(portal)
                end
            end
            updateWorldState(...)
            RefreshLinkedPortals()
        end)
        rawset(game, "_bsp_world_state_guarded", true)
    end
end

InstallPortalGuards()

local installed = false
AddSimPostInit(function()
    if not installed then
        InstallPortalGuards()
        installed = true
    end
    local portals = rawget(game, "ShardPortals")
    if type(portals) == "table" then
        for _, portal in ipairs(portals) do
            ProtectPortal(portal)
        end
    end
    RefreshLinkedPortals()
end)
`
