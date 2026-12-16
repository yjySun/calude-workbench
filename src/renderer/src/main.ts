import { createApp } from 'vue'
import './styles.css'
import App from './App.vue'
import { initTheme } from './store'

initTheme()

const platform = window.api?.platform
if (platform) document.documentElement.classList.add(`platform-${platform}`)

createApp(App).mount('#app')
