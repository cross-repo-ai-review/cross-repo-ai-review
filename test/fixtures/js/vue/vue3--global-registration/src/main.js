import { createApp } from 'vue';
import Select from '@acme/select';
import App from './App.vue';

// Registered once for the whole app: templates use <acme-select> without importing it.
createApp(App).component('acme-select', Select).mount('#app');
