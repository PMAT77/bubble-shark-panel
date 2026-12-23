import type { AiProviderPresetDto, AiSearchProvider } from '../../../../shared/contracts/ai'

/** 预设模型厂商模板（按 runtimeMode 自动适配本地 Ollama 地址） */
export const AI_PROVIDER_PRESETS: readonly AiProviderPresetDto[] = [
  {
    id: 'zhipu',
    name: '智谱 BigModel',
    protocol: 'openai-compatible',
    defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    suggestedModels: ['glm-4-flash', 'glm-4.5-flash', 'glm-4-plus'],
    isFreeTierAvailable: true,
    allowLocalAddressDefault: false,
    useSystemProxyDefault: false,
    docHint: 'glm-4-flash 提供免费调用额度，国内直连无需代理',
  },
  {
    id: 'siliconflow',
    name: '硅基流动 SiliconFlow',
    protocol: 'openai-compatible',
    defaultBaseUrl: 'https://api.siliconflow.cn/v1',
    suggestedModels: ['Qwen/Qwen2.5-7B-Instruct', 'deepseek-ai/DeepSeek-R1-Distill-Qwen-7B', 'deepseek-ai/DeepSeek-V3'],
    isFreeTierAvailable: true,
    allowLocalAddressDefault: false,
    useSystemProxyDefault: false,
    docHint: '含多款免费开源模型，国内直连无需代理',
  },
  {
    id: 'gemini',
    name: 'Google Gemini（官方直连）',
    protocol: 'gemini',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    suggestedModels: ['gemini-2.5-flash', 'gemini-2.5-pro'],
    isFreeTierAvailable: true,
    allowLocalAddressDefault: false,
    useSystemProxyDefault: true,
    docHint: '原生协议支持 Google 搜索 grounding，国内网络需启用代理',
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    protocol: 'openai-compatible',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    suggestedModels: ['deepseek-chat', 'deepseek-reasoner'],
    isFreeTierAvailable: false,
    allowLocalAddressDefault: false,
    useSystemProxyDefault: false,
    docHint: '支持思考链输出，性价比高，国内直连',
  },
  {
    id: 'anthropic',
    name: 'Anthropic Claude（官方直连）',
    protocol: 'anthropic',
    defaultBaseUrl: 'https://api.anthropic.com',
    suggestedModels: ['claude-sonnet-4-5', 'claude-haiku-4-5'],
    isFreeTierAvailable: false,
    allowLocalAddressDefault: false,
    useSystemProxyDefault: true,
    docHint: '原生 /v1/messages 协议，支持官方联网检索，国内网络需启用代理',
  },
  {
    id: 'dashscope',
    name: '通义千问 DashScope',
    protocol: 'openai-compatible',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    suggestedModels: ['qwen-plus', 'qwen-turbo', 'qwen-max'],
    isFreeTierAvailable: true,
    allowLocalAddressDefault: false,
    useSystemProxyDefault: false,
    docHint: '阿里云百炼兼容端点，新账号通常含免费额度',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    protocol: 'openai-compatible',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    suggestedModels: ['google/gemini-2.5-flash:free', 'deepseek/deepseek-chat-v3-0324:free', 'anthropic/claude-sonnet-4'],
    isFreeTierAvailable: true,
    allowLocalAddressDefault: false,
    useSystemProxyDefault: true,
    docHint: '聚合多厂商模型，带 :free 后缀模型可免费体验',
  },
  {
    id: 'ollama',
    name: '本地 Ollama',
    protocol: 'openai-compatible',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    dockerBaseUrl: 'http://host.docker.internal:11434/v1',
    suggestedModels: ['qwen2.5:7b', 'llama3.1:8b', 'deepseek-r1:7b'],
    isFreeTierAvailable: true,
    allowLocalAddressDefault: true,
    useSystemProxyDefault: false,
    docHint: '本机私有推理无需 API Key；Docker 模式自动填入 host.docker.internal',
  },
  {
    id: 'custom',
    name: '自定义端点',
    protocol: 'openai-compatible',
    defaultBaseUrl: '',
    suggestedModels: [],
    isFreeTierAvailable: false,
    allowLocalAddressDefault: false,
    useSystemProxyDefault: true,
    docHint: '兼容任意 OpenAI / Anthropic / Gemini 协议端点或中转站',
  },
]

export function listAiProviderPresets(runtimeMode: string): AiProviderPresetDto[] {
  return AI_PROVIDER_PRESETS.map(preset => ({
    ...preset,
    defaultBaseUrl: runtimeMode === 'docker' && preset.dockerBaseUrl
      ? preset.dockerBaseUrl
      : preset.defaultBaseUrl,
    suggestedModels: [...preset.suggestedModels],
  }))
}

export const AI_SEARCH_PROVIDER_LABELS: Record<AiSearchProvider, string> = {
  none: '未配置',
  tavily: 'Tavily',
  bocha: '博查 Bocha',
  brave: 'Brave Search',
  searxng: 'SearXNG（自建）',
}

export function describeAiSearchProvider(provider: AiSearchProvider): string {
  return AI_SEARCH_PROVIDER_LABELS[provider] ?? '未配置'
}
