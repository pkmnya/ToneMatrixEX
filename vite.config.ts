import { defineConfig, type Plugin, type ResolvedConfig } from 'vite'
import fs from 'fs'
import path from 'path'
import { pwaPlugin, bundledLanguagePlugin } from './build/pwa.mjs'

// 自定义插件：自动扫描 public/pm 并生成 index.json
function generatePmIndexPlugin() {
  const generateIndex = () => {
    const pmDir = path.resolve(process.cwd(), 'public/pm');
    const outputFile = path.join(pmDir, 'index.json');
    
    const result = { folders: [] };
    if (fs.existsSync(pmDir)) {
      const entries = fs.readdirSync(pmDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          const folderName = entry.name;
          const folderPath = path.join(pmDir, folderName);
          const files = fs.readdirSync(folderPath).filter(f => f.endsWith('.mp3'));
          
          const folderData = { name: folderName, sample: null, songs: [] as {name:string, path:string}[] };
          for (const file of files) {
            if (folderName !== 'common' && file === `${folderName}.mp3`) {
              folderData.sample = `${folderName}/${file}`;
            } else {
              folderData.songs.push({
                name: file.replace('.mp3', ''),
                path: `${folderName}/${file}`
              });
            }
          }
          if (folderData.sample || folderData.songs.length > 0 || folderName === 'common') {
             result.folders.push(folderData);
          }
        }
      }
    }
    
    // 如果没有 pm 目录，创建一个避免报错
    if (!fs.existsSync(pmDir)) {
      fs.mkdirSync(pmDir, { recursive: true });
    }
    fs.writeFileSync(outputFile, JSON.stringify(result, null, 2));
  };

  return {
    name: 'generate-pm-index',
    buildStart() {
      generateIndex();
    }
  };
}

// 桌面版只复制运行所需资源，不复制作品试听目录，也不修改 public 源文件。
function desktopPublicAssetsPlugin(): Plugin {
  let config: ResolvedConfig;
  return {
    name: 'desktop-public-assets',
    apply: 'build',
    configResolved(resolved) {
      config = resolved;
    },
    writeBundle(options) {
      if (!config.publicDir || !fs.existsSync(config.publicDir)) return;
      const outDir = path.resolve(config.root, options.dir ?? config.build.outDir);
      for (const entry of fs.readdirSync(config.publicDir, { withFileTypes: true })) {
        if (entry.name === 'pm') continue;
        fs.cpSync(path.join(config.publicDir, entry.name), path.join(outDir, entry.name), {
          recursive: true,
        });
      }
    },
  };
}

export default defineConfig(({ mode }) => {
  const isOffline = mode === 'desktop' || process.env.OFFLINE_BUILD === 'true';
  const isGitHubPages = !isOffline && process.env.GITHUB_PAGES === 'true';

  return {
    plugins: [bundledLanguagePlugin(), ...(isOffline ? [desktopPublicAssetsPlugin()] : [generatePmIndexPlugin(), pwaPlugin()])],
    define: {
      'import.meta.env.VITE_DESKTOP_BUILD': JSON.stringify(isOffline ? 'true' : 'false'),
      __VUE_OPTIONS_API__: true,
      __VUE_PROD_DEVTOOLS__: false,
      __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: false,
    },
    base: isGitHubPages ? '/ToneMatrixEX/' : (isOffline ? './' : '/'),
    build: {
      outDir: 'dist',
      copyPublicDir: !isOffline,
      sourcemap: false,
      rollupOptions: {
        output: {
          // 代码分块策略，将大库单独打包
          manualChunks(id) {
            if (id.includes('node_modules/tone')) return 'tone';
            if (id.includes('node_modules/lamejs')) return 'lamejs';
          }
        }
      }
    },
    server: {
      host: '127.0.0.1',
      port: 5173,
      open: true,  // 启动时自动打开浏览器
    }
  };
})
