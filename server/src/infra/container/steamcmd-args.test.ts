import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  buildSteamcmdAppUpdateArgs,
  buildSteamcmdCommandPrefix,
  buildSteamcmdWorkshopDownloadArgs,
} from './steamcmd-args'

describe('steamcmd-args platform switching', () => {
  it('defaults to linux platform type for Docker / Native / Embedded', () => {
    const prefix = buildSteamcmdCommandPrefix()
    assert.deepEqual(prefix, [
      '+@ShutdownOnFailedCommand',
      '1',
      '+@NoPromptForPassword',
      '1',
      '+@sSteamCmdForcePlatformType',
      'linux',
    ])

    const appArgs = buildSteamcmdAppUpdateArgs('/dst', '343050', ['+login', 'anonymous'])
    assert.equal(appArgs[appArgs.indexOf('+@sSteamCmdForcePlatformType') + 1], 'linux')
  })

  it('switches to windows platform type for Windows desktop mode', () => {
    const appArgs = buildSteamcmdAppUpdateArgs(
      'D:\\BubbleSharkData\\instances\\demo',
      '343050',
      ['+login', 'anonymous'],
      { platformType: 'windows' },
    )
    assert.equal(appArgs[appArgs.indexOf('+@sSteamCmdForcePlatformType') + 1], 'windows')

    const workshopArgs = buildSteamcmdWorkshopDownloadArgs(
      'D:\\BubbleSharkData\\instances\\demo',
      '322330',
      ['3793502052'],
      ['+login', 'anonymous'],
      { platformType: 'windows' },
    )
    assert.equal(workshopArgs[workshopArgs.indexOf('+@sSteamCmdForcePlatformType') + 1], 'windows')
  })
})
