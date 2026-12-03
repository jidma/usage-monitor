import { createApp } from 'vue';
import { createPinia } from 'pinia';
import Standalone from './Standalone.vue';
createApp(Standalone).use(createPinia()).mount('#app');
