import api from '../index'
import type {
  LobbyRegionsResponse,
  LobbyRoomDetailQuery,
  LobbyRoomDetailResponse,
  LobbySearchQuery,
  LobbySearchResponse,
  LobbyTokenSavePayload,
  LobbyTokenStatusDto,
} from '../../../shared/contracts/lobby'

export type {
  LobbyModItem,
  LobbyOwnInstanceMatch,
  LobbyOwnInstanceStatusDto,
  LobbyPlatform,
  LobbyPlayerItem,
  LobbyRegionItem,
  LobbyRegionsResponse,
  LobbyRoomDetailPayload,
  LobbyRoomDetailQuery,
  LobbyRoomDetailResponse,
  LobbyRoomSummaryDto,
  LobbySearchQuery,
  LobbySearchResponse,
  LobbySortBy,
  LobbyTokenSavePayload,
  LobbyTokenSource,
  LobbyTokenStatusDto,
  LobbyTriFilter,
} from '../../../shared/contracts/lobby'

export default {
  getLobbyRegions: () => api.get('app/dst/lobby/regions', {
    suppressErrorToast: true,
  }) as Promise<{ data: LobbyRegionsResponse }>,

  searchLobbyRooms: (params: Partial<LobbySearchQuery>) => api.get('app/dst/lobby/rooms', {
    params,
    suppressErrorToast: true,
  }) as Promise<{ data: LobbySearchResponse }>,

  getLobbyRoomDetail: (params: LobbyRoomDetailQuery) => api.get('app/dst/lobby/detail', {
    params,
    suppressErrorToast: true,
  }) as Promise<{ data: LobbyRoomDetailResponse }>,

  getLobbyTokenStatus: () => api.get('app/system/lobby-token', {
    suppressErrorToast: true,
  }) as Promise<{ data: LobbyTokenStatusDto }>,

  saveLobbyToken: (payload: LobbyTokenSavePayload) => api.put('app/system/lobby-token', payload, {
    suppressErrorToast: true,
  }) as Promise<{ data: LobbyTokenStatusDto }>,
}
