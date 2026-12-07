import { useState } from 'react';
import { Button } from '@/components/ui';
import { t } from '@/lib/i18n';
import { showToast } from '@/data/store';

const MCP_CONFIG = [
  '{',
  '  "mcpServers": {',
  '    "arclet": {',
  '      "command": "C:/Zhexii/arclet-agent.exe",',
  '      "args": []',
  '    }',
  '  }',
  '}',
].join('\n');

/** 展示本机 MCP 接入步骤，并提供示例配置复制入口。 */
export function AgentSettings() {
  const [copied, setCopied] = useState(false);
  /** 将示例配置写入剪贴板，短暂显示成功状态，失败时提示手动复制。 */
  async function copyConfig() {
    try {
      await navigator.clipboard.writeText(MCP_CONFIG);
      setCopied(true);
      window.setTimeout(/* 恢复复制按钮的默认状态 */ () => setCopied(false), 1600);
    } catch {
      showToast(t('复制失败，请手动复制配置'), undefined, 'danger');
    }
  }

  return (
    <section className="settings__group">
      <h3 className="settings__head">{t('Agent 接入')}</h3>
      <p className="settings__note">{t('褶隙通过 MCP stdio 提供本机 Agent 接口。客户端启动独立进程，不需要 HTTP 服务；首次使用前先运行一次桌面应用。')}</p>
      <div className="settings__agent-step">
        <strong>{t('1. 构建 Agent')}</strong>
        <code>pnpm agent:build</code>
        <span>{t('生成 src-tauri/target/release/arclet-agent.exe；将它放到固定路径供客户端调用。')}</span>
      </div>
      <div className="settings__agent-step">
        <strong>{t('2. 配置 MCP 客户端')}</strong>
        <span>{t('把下面的 JSON 加到客户端 MCP 配置文件中，并将 command 改成 Agent EXE 的实际路径。')}</span>
        <pre className="settings__code"><code>{MCP_CONFIG}</code></pre>
        <Button variant="soft" size="sm" icon={copied ? 'check' : 'copy'} onClick={/* 将示例配置复制到剪贴板 */ () => void copyConfig()}>{copied ? t('已复制') : t('复制配置')}</Button>
      </div>
      <div className="settings__agent-step">
        <strong>{t('3. 按需开启写入')}</strong>
        <span>{t('默认只读。确认客户端需要修改任务时，把 args 改成 ["--allow-write"]；只授予可信的本机 Agent。')}</span>
      </div>
      <p className="settings__note">{t('默认连接本机数据库：%APPDATA%\\cn.peoples.todo\\peoples-todo.db。详细工具说明、字段规则与错误处理见项目 docs/agent-api.md。')}</p>
    </section>
  );
}
