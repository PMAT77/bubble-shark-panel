/** Runs inside DST, including when a save is loaded again in the same server process. */
export const WORLD_PORTAL_RUNTIME = `if GetModConfigData("refresh_portals", true) ~= true then
    return
end

local game = GLOBAL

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
                self:ValidateAndPushEvents()
                return
            end
            return setDestinationWorld(self, world_id, permanent)
        end
        migrator._bsp_cancel_guarded = true
    end
end

local function RefreshLinkedPortals()
    for _, portal in game.ipairs(game.ShardPortals or {}) do
        local migrator = portal.components.worldmigrator
        -- DST can mark fixed portals missing when an unrelated shard changes state.
        if migrator and not migrator.auto and game.Shard_IsWorldAvailable(migrator.linkedWorld)
            and migrator.disabledsources:HasModifier(portal, "MISSINGSHARD") then
            migrator:ClearDisabledWithReason("MISSINGSHARD")
            migrator:ValidateAndPushEvents()
        end
    end
end

local function InstallPortalGuards()
    if type(game.Shard_UpdatePortalState) == "function" and not game._bsp_portal_state_guarded then
        local updatePortalState = game.Shard_UpdatePortalState
        game.Shard_UpdatePortalState = function(portal)
            ProtectPortal(portal)
            local migrator = portal and portal.components and portal.components.worldmigrator
            if IsCancelled(migrator) then
                migrator:ValidateAndPushEvents()
                return
            end
            return updatePortalState(portal)
        end
        game._bsp_portal_state_guarded = true
    end

    if type(game.Shard_UpdateWorldState) == "function" and not game._bsp_world_state_guarded then
        local updateWorldState = game.Shard_UpdateWorldState
        game.Shard_UpdateWorldState = function(...)
            for _, portal in game.ipairs(game.ShardPortals or {}) do
                ProtectPortal(portal)
            end
            updateWorldState(...)
            RefreshLinkedPortals()
        end
        game._bsp_world_state_guarded = true
    end
end

InstallPortalGuards()

local installed = false
AddSimPostInit(function()
    if not installed then
        InstallPortalGuards()
        installed = true
    end
    for _, portal in game.ipairs(game.ShardPortals or {}) do
        ProtectPortal(portal)
    end
    RefreshLinkedPortals()
end)
`
