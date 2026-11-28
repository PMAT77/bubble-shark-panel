type NamedWorld = { displayName: string } & ({ directory: string } | { id: string } | { worldId: string })

export function worldNameLabel(world: NamedWorld): string {
  const name = world.displayName
  const usesDefaultName = 'directory' in world
    ? world.directory === name
    : ('id' in world ? world.id : world.worldId) === name.toLowerCase()
  if (usesDefaultName && name === 'Master') return '主世界'
  if (usesDefaultName && name === 'Caves') return '洞穴'
  return name
}
