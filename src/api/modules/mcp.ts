import api from '../index'
import type {
  ApiTokenInstanceScope,
  ApiTokenItem,
  CreateApiTokenRequest,
  CreateApiTokenResponse,
  McpConnectionInfo,
  McpProfile,
  McpToolMeta,
} from '../../../shared/contracts/api-token'

export type {
  ApiTokenInstanceScope,
  ApiTokenItem,
  CreateApiTokenRequest,
  CreateApiTokenResponse,
  McpConnectionInfo,
  McpProfile,
  McpToolMeta,
}

const apiMcp = {
  getMcpInfo: () => api.get<McpConnectionInfo>('api/v1/mcp/info'),
  listTokens: () => api.get<{ tokens: ApiTokenItem[] }>('api/v1/tokens'),
  createToken: (payload: CreateApiTokenRequest) => api.post<CreateApiTokenResponse>('api/v1/tokens', payload),
  revokeToken: (tokenId: string) => api.delete<{ revoked: boolean, tokenId: string }>(`api/v1/tokens/${encodeURIComponent(tokenId)}`),
}

export default apiMcp
