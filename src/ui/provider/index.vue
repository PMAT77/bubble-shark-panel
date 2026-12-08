<script setup lang="ts">
import type { GlobalThemeOverrides } from 'naive-ui'
import { darkTheme, dateZhCN, zhCN } from 'naive-ui'
import { isDesktopShell } from '@/utils/desktop-bridge'

const appSettingsStore = useAppSettingsStore()
const desktopShell = isDesktopShell()

if (desktopShell) {
  document.documentElement.setAttribute('data-bsp-desktop', 'true')
  appSettingsStore.setColorScheme('dark')
}

function oklchToRgb(lightness: number, chroma: number, hue: number) {
  const hueInRadians = hue * Math.PI / 180
  const a = chroma * Math.cos(hueInRadians)
  const b = chroma * Math.sin(hueInRadians)

  const l = lightness + 0.3963377774 * a + 0.2158037573 * b
  const m = lightness - 0.1055613458 * a - 0.0638541728 * b
  const s = lightness - 0.0894841775 * a - 1.291485548 * b

  const l3 = l ** 3
  const m3 = m ** 3
  const s3 = s ** 3

  return [
    toSrgbChannel(4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3),
    toSrgbChannel(-1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3),
    toSrgbChannel(-0.0041960863 * l3 - 0.7034186147 * m3 + 1.707614701 * s3),
  ]
}

function toSrgbChannel(value: number) {
  const clampedValue = Math.min(Math.max(value, 0), 1)
  const srgbValue = clampedValue <= 0.0031308
    ? 12.92 * clampedValue
    : 1.055 * clampedValue ** (1 / 2.4) - 0.055

  return Math.round(srgbValue * 255)
}

function parseOklchValue(value: string) {
  return value.trim().split(/\s+/).map(channel => Number.parseFloat(channel)) as [number, number, number]
}

const themeOverrides = ref<GlobalThemeOverrides>({
  common: {
    primaryColor: '',
    primaryColorHover: '',
  },
  Button: {
    textColor: '',
  },
})

if (desktopShell) {
  watch(() => appSettingsStore.currentColorScheme, (scheme) => {
    if (scheme !== 'dark') {
      appSettingsStore.setColorScheme('dark')
    }
  }, { immediate: true })
}

watch([
  () => appSettingsStore.currentColorScheme,
  () => appSettingsStore.settings.theme.radius,
], () => {
  const rootStyles = getComputedStyle(document.documentElement)
  const radiusValue = Number.parseFloat(rootStyles.getPropertyValue('--radius')) || 0.5

  if (desktopShell) {
    themeOverrides.value = {
      common: {
        primaryColor: '#E8923A',
        primaryColorHover: '#F3A14C',
        primaryColorPressed: '#CF7E28',
        primaryColorSuppl: '#E8923A',
        bodyColor: '#141210',
        cardColor: '#1F1B17',
        modalColor: '#1F1B17',
        popoverColor: '#1F1B17',
        tableColor: '#1F1B17',
        tableColorHover: '#26211C',
        tableHeaderColor: '#191613',
        inputColor: '#141210',
        inputColorDisabled: '#191613',
        actionColor: '#191613',
        hoverColor: '#26211C',
        borderColor: '#2E2822',
        dividerColor: '#29231D',
        textColorBase: '#F3EDE6',
        textColor1: '#F3EDE6',
        textColor2: '#D6CBC0',
        textColor3: '#A99E93',
        placeholderColor: '#7C7268',
        borderRadius: `${radiusValue * 16}px`,
        borderRadiusSmall: `${radiusValue * 12}px`,
      },
      Button: {
        textColor: '#F3EDE6',
        textColorPrimary: '#1A120A',
        textColorHoverPrimary: '#1A120A',
        textColorPressedPrimary: '#1A120A',
        textColorFocusPrimary: '#1A120A',
      },
      Tabs: {
        tabTextColorActiveLine: '#F5B36B',
        tabTextColorHoverLine: '#F3EDE6',
        barColor: '#E8923A',
      },
    }
    return
  }

  const primaryColor = oklchToRgb(...parseOklchValue(rootStyles.getPropertyValue('--primary')))
  const foregroundColor = oklchToRgb(...parseOklchValue(rootStyles.getPropertyValue('--foreground')))
  const backgroundColor = oklchToRgb(...parseOklchValue(rootStyles.getPropertyValue('--background')))
  themeOverrides.value = {
    common: {
      primaryColor: `rgb(${primaryColor.join(',')})`,
      primaryColorHover: `rgba(${primaryColor.join(',')},0.8)`,
      primaryColorPressed: `rgb(${primaryColor.join(',')})`,
      bodyColor: `rgb(${backgroundColor.join(',')})`,
      borderRadius: `${radiusValue * 16}px`,
      borderRadiusSmall: `${radiusValue * 12}px`,
    },
    Button: {
      textColor: `rgb(${foregroundColor.join(',')})`,
    },
  }
}, {
  immediate: true,
})
</script>

<template>
  <NConfigProvider :locale="zhCN" :date-locale="dateZhCN" :theme="(desktopShell || appSettingsStore.currentColorScheme === 'dark') ? darkTheme : undefined" :theme-overrides="themeOverrides" class="h-full">
    <NLoadingBarProvider>
      <NDialogProvider>
        <NNotificationProvider placement="top-right">
          <NMessageProvider>
            <NModalProvider>
              <slot />
              <NGlobalStyle />
            </NModalProvider>
          </NMessageProvider>
        </NNotificationProvider>
      </NDialogProvider>
    </NLoadingBarProvider>
  </NConfigProvider>
</template>
