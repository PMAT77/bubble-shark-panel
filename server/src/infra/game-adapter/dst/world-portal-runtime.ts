/** Runs inside DST, including when a save is loaded again in the same server process. */
export const WORLD_PORTAL_RUNTIME = `if GetModConfigData("refresh_portals", true) ~= true then
    return
end

local game = GLOBAL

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

local installed = false
AddSimPostInit(function()
    if not installed then
        local updateWorldState = game.Shard_UpdateWorldState
        game.Shard_UpdateWorldState = function(...)
            updateWorldState(...)
            RefreshLinkedPortals()
        end
        installed = true
    end
    RefreshLinkedPortals()
end)
`
