<script setup lang="ts">
import { useId } from 'vue'
import { useChristmasEgg } from '@/composables/useChristmasEgg'

defineOptions({
  name: 'WorldEmptyIllustration',
})

const { isChristmasSeason } = useChristmasEgg()

const uid = useId()
const ids = {
  halo: `${uid}-halo`,
  stone: `${uid}-stone`,
  stoneDark: `${uid}-stone-dark`,
  void: `${uid}-void`,
  ember: `${uid}-ember`,
  ground: `${uid}-ground`,
}
</script>

<template>
  <svg
    class="world-empty-illustration"
    viewBox="0 0 240 164"
    width="220"
    height="150"
    fill="none"
    aria-hidden="true"
    focusable="false"
  >
    <defs>
      <radialGradient :id="ids.halo" cx="50%" cy="56%" r="48%">
        <stop offset="0%" stop-color="#E8923A" stop-opacity="0.34" />
        <stop offset="48%" stop-color="#E8923A" stop-opacity="0.11" />
        <stop offset="100%" stop-color="#141210" stop-opacity="0" />
      </radialGradient>
      <linearGradient :id="ids.stone" x1="0%" y1="0%" x2="0%" y2="100%">
        <stop offset="0%" stop-color="#52463B" />
        <stop offset="55%" stop-color="#3A3129" />
        <stop offset="100%" stop-color="#251F1A" />
      </linearGradient>
      <linearGradient :id="ids.stoneDark" x1="0%" y1="0%" x2="0%" y2="100%">
        <stop offset="0%" stop-color="#3C332B" />
        <stop offset="100%" stop-color="#1E1915" />
      </linearGradient>
      <radialGradient :id="ids.void" cx="50%" cy="62%" r="60%">
        <stop offset="0%" stop-color="#2E1E12" />
        <stop offset="65%" stop-color="#1A1511" />
        <stop offset="100%" stop-color="#120F0C" />
      </radialGradient>
      <radialGradient :id="ids.ember" cx="50%" cy="52%" r="50%">
        <stop offset="0%" stop-color="#FDE4BC" stop-opacity="0.92" />
        <stop offset="32%" stop-color="#F5B36B" stop-opacity="0.52" />
        <stop offset="68%" stop-color="#E8923A" stop-opacity="0.16" />
        <stop offset="100%" stop-color="#E8923A" stop-opacity="0" />
      </radialGradient>
      <linearGradient :id="ids.ground" x1="0%" y1="0%" x2="100%" y2="0%">
        <stop offset="0%" stop-color="#2B241E" stop-opacity="0" />
        <stop offset="22%" stop-color="#3A3129" stop-opacity="0.85" />
        <stop offset="50%" stop-color="#4A3F35" stop-opacity="1" />
        <stop offset="78%" stop-color="#3A3129" stop-opacity="0.85" />
        <stop offset="100%" stop-color="#2B241E" stop-opacity="0" />
      </linearGradient>
    </defs>

    <!-- 背景微光晕 -->
    <ellipse class="portal-halo" cx="120" cy="92" rx="88" ry="64" :fill="`url(#${ids.halo})`" />

    <!-- 星轨与地图虚线弧 -->
    <g class="portal-sky">
      <path
        d="M36 96 A86 74 0 0 1 204 96"
        stroke="#362E27"
        stroke-width="1"
        stroke-dasharray="3 6"
        stroke-linecap="round"
      />
      <path
        d="M54 62 A68 58 0 0 1 186 62"
        stroke="#4A3F35"
        stroke-opacity="0.55"
        stroke-width="0.9"
        stroke-dasharray="2 7"
        stroke-linecap="round"
      />
      <!-- 弯月 -->
      <path
        d="M178 24 A8.5 8.5 0 1 0 189 35 A6.6 6.6 0 1 1 178 24 Z"
        fill="#5A4D40"
        fill-opacity="0.65"
        stroke="#120F0C"
        stroke-width="1"
      />
      <!-- 零星微光点 -->
      <circle cx="52" cy="48" r="1.4" fill="#5A4D40" />
      <circle cx="67" cy="30" r="1" fill="#F5B36B" fill-opacity="0.55" />
      <circle cx="159" cy="22" r="1.1" fill="#5A4D40" />
      <circle cx="195" cy="54" r="1.3" fill="#4A3F35" />
      <path d="M40 70 L42 66.5 L44 70 L47.5 72 L44 74 L42 77.5 L40 74 L36.5 72 Z" fill="#F5B36B" fill-opacity="0.28" />
    </g>

    <!-- 远景松林剪影（左/右） -->
    <g class="portal-pines">
      <!-- 远层 -->
      <path d="M44 134 L50 112 L46 113 L53 94 L49 95 L55 78 L61 95 L57 94 L64 113 L60 112 L66 134 Z" fill="#1E1A16" stroke="#120F0C" stroke-width="1.2" stroke-linejoin="round" />
      <path d="M174 134 L180 114 L176 115 L183 96 L179 97 L185 81 L191 97 L187 96 L194 115 L190 114 L196 134 Z" fill="#1E1A16" stroke="#120F0C" stroke-width="1.2" stroke-linejoin="round" />
      <!-- 中层 -->
      <path d="M22 135 L29 116 L25 117 L32 100 L28 101 L34 86 L40 101 L36 100 L43 117 L39 116 L46 135 Z" fill="#2A241E" stroke="#120F0C" stroke-width="1.5" stroke-linejoin="round" />
      <path d="M194 135 L201 118 L197 119 L204 103 L200 104 L206 90 L212 104 L208 103 L215 119 L211 118 L218 135 Z" fill="#2A241E" stroke="#120F0C" stroke-width="1.5" stroke-linejoin="round" />
      <!-- 前层矮松 -->
      <path d="M56 136 L62 122 L59 123 L64 110 L69 123 L66 122 L72 136 Z" fill="#342C25" stroke="#120F0C" stroke-width="1.5" stroke-linejoin="round" />
      <path d="M168 136 L174 123 L171 124 L176 112 L181 124 L178 123 L184 136 Z" fill="#342C25" stroke="#120F0C" stroke-width="1.5" stroke-linejoin="round" />
    </g>

    <!-- 绚丽之门主体 -->
    <g class="portal-arch">
      <!-- 门洞暗影与内腔 -->
      <path
        d="M89 135 V88 C89 65 103 52 120 52 C137 52 151 65 151 88 V135 Z"
        :fill="`url(#${ids.void})`"
        stroke="#120F0C"
        stroke-width="2"
      />

      <!-- 门扉内部待唤醒琥珀微光 -->
      <ellipse class="portal-inner-glow" cx="120" cy="96" rx="28" ry="34" :fill="`url(#${ids.ember})`" />

      <!-- 门内微弱旋涡刻度 -->
      <path
        class="portal-inner-glow"
        d="M101 126 C99 102 103 78 120 71 C137 78 141 102 139 126"
        stroke="#F5B36B"
        stroke-opacity="0.22"
        stroke-width="1"
        stroke-dasharray="4 5"
        stroke-linecap="round"
      />
      <ellipse
        class="portal-inner-glow"
        cx="120"
        cy="95"
        rx="16"
        ry="21"
        stroke="#E8923A"
        stroke-opacity="0.24"
        stroke-width="0.9"
      />

      <!-- 外拱石框 -->
      <path
        d="M78 135 V86 C78 58 96 41 120 41 C144 41 162 58 162 86 V135 H149 V88 C149 66 136 53 120 53 C104 53 91 66 91 88 V135 Z"
        :fill="`url(#${ids.stone})`"
        stroke="#120F0C"
        stroke-width="2.2"
        stroke-linejoin="round"
      />

      <!-- 左右柱面手绘刻槽 -->
      <path d="M84 94 V126 M156 94 V126" stroke="#1E1915" stroke-width="1.3" stroke-linecap="round" />
      <path d="M81 104 H88 M152 104 H159 M81 118 H88 M152 118 H159" stroke="#120F0C" stroke-width="1.2" stroke-linecap="round" />

      <!-- 柱顶卷饰与小十字尖顶 -->
      <path
        d="M71 67 C71 61 77 58 84 60 L90 71 H74 C72 70 71 69 71 67 Z"
        :fill="`url(#${ids.stone})`"
        stroke="#120F0C"
        stroke-width="2"
        stroke-linejoin="round"
      />
      <path
        d="M169 67 C169 61 163 58 156 60 L150 71 H166 C168 70 169 69 169 67 Z"
        :fill="`url(#${ids.stone})`"
        stroke="#120F0C"
        stroke-width="2"
        stroke-linejoin="round"
      />
      <path d="M80 59 V47 M75 52 H85" stroke="#4A3F35" stroke-width="3.2" stroke-linecap="round" />
      <path d="M80 59 V47 M75 52 H85" stroke="#120F0C" stroke-width="1.4" stroke-linecap="round" />
      <path d="M160 59 V47 M155 52 H165" stroke="#4A3F35" stroke-width="3.2" stroke-linecap="round" />
      <path d="M160 59 V47 M155 52 H165" stroke="#120F0C" stroke-width="1.4" stroke-linecap="round" />

      <!-- 拱顶门冠与象征性拱心徽记 -->
      <path
        d="M99 45 C103 33 111 28 120 28 C129 28 137 33 141 45 L134 54 C129 51 111 51 106 54 Z"
        :fill="`url(#${ids.stone})`"
        stroke="#120F0C"
        stroke-width="2.1"
        stroke-linejoin="round"
      />
      <!-- 徽记外框（菱眼轮廓） -->
      <path
        d="M108 42 Q120 33 132 42 Q120 50 108 42 Z"
        fill="#1E1915"
        stroke="#120F0C"
        stroke-width="1.5"
      />
      <circle cx="120" cy="41.5" r="3.4" fill="#F5B36B" fill-opacity="0.72" stroke="#120F0C" stroke-width="1.1" />
      <circle cx="120" cy="41.5" r="1.3" fill="#FDE4BC" />

      <!-- 柱身两侧小裂纹（墨线肌理） -->
      <path d="M97 58 L95 62 L98 65 M144 59 L146 63" stroke="#120F0C" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round" />

      <!-- 缠绕藤蔓与小叶刺 -->
      <path
        d="M78 132 C72 125 75 117 82 114 C86 112 89 107 85 101 M162 132 C168 126 165 118 159 115 C154 113 151 107 156 100"
        stroke="#1E1915"
        stroke-width="2.2"
        stroke-linecap="round"
        fill="none"
      />
      <path d="M75 123 L70 120 L74 118 Z M85 108 L90 106 L86 104 Z M165 123 L170 120 L166 118 Z M155 108 L150 106 L154 104 Z" fill="#4A3F35" stroke="#120F0C" stroke-width="1" stroke-linejoin="round" />

      <!-- 中心四芒星火种 -->
      <g class="portal-spark">
        <path
          d="M120 82 L122.4 92.2 L132.5 95 L122.4 97.8 L120 108 L117.6 97.8 L107.5 95 L117.6 92.2 Z"
          fill="#F5B36B"
          stroke="#120F0C"
          stroke-width="1.2"
          stroke-linejoin="round"
        />
        <circle cx="120" cy="95" r="2.2" fill="#FDE4BC" />
      </g>

      <!-- 石柱底座 -->
      <rect x="72" y="128" width="23" height="9" rx="1.5" :fill="`url(#${ids.stoneDark})`" stroke="#120F0C" stroke-width="1.9" />
      <rect x="145" y="128" width="23" height="9" rx="1.5" :fill="`url(#${ids.stoneDark})`" stroke="#120F0C" stroke-width="1.9" />
    </g>

    <!-- 前景石阶与渐隐地平线 -->
    <g class="portal-ground">
      <line x1="12" y1="138" x2="228" y2="138" :stroke="`url(#${ids.ground})`" stroke-width="1.4" stroke-linecap="round" />
      <rect x="82" y="135" width="76" height="6" rx="1.5" fill="#2F2821" stroke="#120F0C" stroke-width="1.6" />
      <rect x="70" y="141" width="100" height="7" rx="1.5" fill="#241E19" stroke="#120F0C" stroke-width="1.6" />
      <!-- 碎石与枯草点缀 -->
      <ellipse cx="52" cy="142" rx="4.5" ry="2.2" fill="#2A241E" stroke="#120F0C" stroke-width="1.2" />
      <ellipse cx="187" cy="143" rx="5.2" ry="2.4" fill="#2A241E" stroke="#120F0C" stroke-width="1.2" />
      <path d="M62 141 L60 135 M64 141 L65 136 M176 141 L177 135 M179 141 L182 136" stroke="#4A3F35" stroke-width="1.3" stroke-linecap="round" />
    </g>

    <!-- 冬季盛宴彩灯与微雪彩蛋（仅圣诞窗口期内渲染） -->
    <g v-if="isChristmasSeason" class="portal-winters-feast">
      <!-- 拱顶彩灯线 -->
      <path
        d="M84 86 C86 58, 102 44, 120 44 C138 44, 154 58, 156 86"
        stroke="#2F3B31"
        stroke-width="1.4"
        stroke-linecap="round"
        fill="none"
      />
      <!-- 7 颗柔和呼吸复古小彩灯 -->
      <g class="feast-bulb feast-bulb-a">
        <circle cx="86" cy="75" r="5" fill="#EF6B6B" fill-opacity="0.22" />
        <circle cx="86" cy="75" r="2.2" fill="#EF6B6B" stroke="#120F0C" stroke-width="0.8" />
      </g>
      <g class="feast-bulb feast-bulb-b">
        <circle cx="93" cy="60" r="5" fill="#F5B36B" fill-opacity="0.24" />
        <circle cx="93" cy="60" r="2.2" fill="#F5B36B" stroke="#120F0C" stroke-width="0.8" />
      </g>
      <g class="feast-bulb feast-bulb-c">
        <circle cx="105" cy="49" r="5" fill="#65C987" fill-opacity="0.24" />
        <circle cx="105" cy="49" r="2.2" fill="#65C987" stroke="#120F0C" stroke-width="0.8" />
      </g>
      <g class="feast-bulb feast-bulb-b">
        <circle cx="120" cy="45" r="5.5" fill="#FDE4BC" fill-opacity="0.28" />
        <circle cx="120" cy="45" r="2.4" fill="#FDE4BC" stroke="#120F0C" stroke-width="0.8" />
      </g>
      <g class="feast-bulb feast-bulb-a">
        <circle cx="135" cy="49" r="5" fill="#7CC7F5" fill-opacity="0.24" />
        <circle cx="135" cy="49" r="2.2" fill="#7CC7F5" stroke="#120F0C" stroke-width="0.8" />
      </g>
      <g class="feast-bulb feast-bulb-c">
        <circle cx="147" cy="60" r="5" fill="#EF6B6B" fill-opacity="0.24" />
        <circle cx="147" cy="60" r="2.2" fill="#EF6B6B" stroke="#120F0C" stroke-width="0.8" />
      </g>
      <g class="feast-bulb feast-bulb-b">
        <circle cx="154" cy="75" r="5" fill="#F5B36B" fill-opacity="0.22" />
        <circle cx="154" cy="75" r="2.2" fill="#F5B36B" stroke="#120F0C" stroke-width="0.8" />
      </g>

      <!-- 松林树顶星与小彩球 -->
      <path d="M34 81 L35.2 84.2 L38.4 85.4 L35.2 86.6 L34 89.8 L32.8 86.6 L29.6 85.4 L32.8 84.2 Z" fill="#F6C85F" stroke="#120F0C" stroke-width="0.7" />
      <path d="M206 85 L207.2 88.2 L210.4 89.4 L207.2 90.6 L206 93.8 L204.8 90.6 L201.6 89.4 L204.8 88.2 Z" fill="#F6C85F" stroke="#120F0C" stroke-width="0.7" />
      <circle cx="32" cy="112" r="1.7" fill="#EF6B6B" />
      <circle cx="37" cy="124" r="1.6" fill="#65C987" />
      <circle cx="64" cy="119" r="1.6" fill="#F6C85F" />
      <circle cx="176" cy="122" r="1.6" fill="#7CC7F5" />
      <circle cx="204" cy="114" r="1.7" fill="#EF6B6B" />
      <circle cx="209" cy="126" r="1.6" fill="#FDE4BC" />

      <!-- 柔和微雪 -->
      <g class="feast-snow feast-snow-1">
        <circle cx="48" cy="36" r="1.5" fill="#F3F7FC" fill-opacity="0.75" />
        <circle cx="110" cy="24" r="1.3" fill="#F3F7FC" fill-opacity="0.68" />
        <circle cx="170" cy="42" r="1.6" fill="#F3F7FC" fill-opacity="0.72" />
      </g>
      <g class="feast-snow feast-snow-2">
        <circle cx="72" cy="64" r="1.4" fill="#F3F7FC" fill-opacity="0.62" />
        <circle cx="144" cy="30" r="1.2" fill="#F3F7FC" fill-opacity="0.65" />
        <circle cx="192" cy="70" r="1.5" fill="#F3F7FC" fill-opacity="0.6" />
      </g>
    </g>
  </svg>
</template>

<style scoped>
.world-empty-illustration {
  display: block;
  width: 220px;
  height: 150px;
  overflow: visible;
  user-select: none;
}

.portal-halo {
  opacity: 0.72;
  transition: opacity 0.35s ease;
}

.portal-inner-glow {
  opacity: 0.78;
  transition: opacity 0.35s ease;
}

.portal-spark {
  transform-box: fill-box;
  transform-origin: center;
  transform: scale(1);
  transition: opacity 0.35s ease, transform 0.35s cubic-bezier(0.22, 1, 0.36, 1);
}

@media (prefers-reduced-motion: no-preference) {
  .portal-arch {
    transform-box: fill-box;
    transform-origin: center bottom;
    animation: portal-enter 0.65s cubic-bezier(0.22, 1, 0.36, 1) backwards;
  }

  .portal-sky {
    animation: sky-enter 0.72s ease-out 0.08s backwards;
  }

  .portal-spark {
    animation: spark-enter 0.7s cubic-bezier(0.22, 1, 0.36, 1) 0.14s backwards;
  }

  .feast-bulb-a {
    animation: feast-glow 2.9s ease-in-out infinite;
  }

  .feast-bulb-b {
    animation: feast-glow 3.4s ease-in-out 0.9s infinite;
  }

  .feast-bulb-c {
    animation: feast-glow 3.1s ease-in-out 1.7s infinite;
  }

  .feast-snow-1 {
    animation: feast-snow-drift 6.5s ease-in-out infinite;
  }

  .feast-snow-2 {
    animation: feast-snow-drift 7.8s ease-in-out 2.1s infinite;
  }
}

@keyframes feast-glow {
  0%,
  100% {
    opacity: 0.72;
  }
  50% {
    opacity: 1;
  }
}

@keyframes feast-snow-drift {
  0%,
  100% {
    transform: translateY(0);
    opacity: 0.55;
  }
  50% {
    transform: translateY(7px);
    opacity: 0.92;
  }
}

@keyframes portal-enter {
  from {
    opacity: 0;
    transform: translateY(8px) scale(0.97);
  }
  to {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
}

@keyframes sky-enter {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}

@keyframes spark-enter {
  from {
    opacity: 0;
    transform: scale(0.72);
  }
  to {
    opacity: 1;
    transform: scale(1);
  }
}
</style>
