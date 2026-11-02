export const AppConfig = {
  // 桌面构建不展示作品试听，也不请求 public/pm 中的音乐。
  enableShowcase: import.meta.env.VITE_DESKTOP_BUILD !== 'true',

  // 是否开启评论区 (Enable comments section)
  enableComments: true,

  // Waline 评论系统后端地址 (Waline server URL)
  walineServerURL: 'https://tonematrixex-comments.vercel.app',

  // 界面其它配置项可以逐步添加在这里
};
