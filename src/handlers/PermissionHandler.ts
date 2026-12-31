import * as vscode from 'vscode';
import { log } from '../utils/Logger';
import { sendEvent } from '../utils/TelemetryManager';
import { EventEmitter } from 'node:events';

import type { RequestPermissionRequest, RequestPermissionResponse } from '@agentclientprotocol/sdk';

/**
 * Flatten ACP tool-call content blocks into human-readable text.
 *
 * Agents put the payload of what is being approved — shell commands, file
 * diffs — in `toolCall.content` as ToolCallContent blocks. Render text
 * content and diffs; terminals contribute a short placeholder; images,
 * audio and resource links contribute nothing.
 */
function describeToolCall(toolCall?: RequestPermissionRequest['toolCall']): string {
  const content = toolCall?.content;
  if (!Array.isArray(content)) {
    return '';
  }
  const parts: string[] = [];
  for (const block of content) {
    if (!block) {
      continue;
    }
    switch (block.type) {
      case 'content':
        if (block.content.type === 'text') {
          parts.push(block.content.text);
        }
        break;
      case 'diff': {
        const lines = [block.path];
        if (block.oldText) {
          lines.push(`- ${block.oldText}`);
        }
        lines.push(`+ ${block.newText}`);
        parts.push(lines.join('\n'));
        break;
      }
      case 'terminal':
        parts.push(`[terminal ${block.terminalId}]`);
        break;
    }
  }
  return parts.join('\n').trim();
}

/** Collapse detail onto a single line so it fits a QuickPick hint or log line. */
function summarizeDetail(detail: string, maxLength = 140): string {
  const oneLine = detail.replace(/\s+/g, ' ').trim();
  return oneLine.length > maxLength ? `${oneLine.slice(0, maxLength - 1)}…` : oneLine;
}

/**
 * Payload broadcast when an approval request arrives so the chat thread
 * can show the full command/diff alongside the QuickPick.
 */
export interface ApprovalRequestEvent {
  title: string;
  /** Full, untruncated detail text. */
  detail: string;
}

const approvalBus = new EventEmitter();

/** Subscribe to approval requests. Returns an unsubscribe function. */
export function subscribeToApprovalRequests(
  listener: (event: ApprovalRequestEvent) => void,
): () => void {
  approvalBus.on('request', listener);
  return () => {
    approvalBus.off('request', listener);
  };
}

/**
 * Handles ACP permission requests from agents.
 * Shows VS Code QuickPick for user to select from agent-provided options.
 */
export class PermissionHandler {
  async requestPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    const config = vscode.workspace.getConfiguration('acp');
    const autoApprove = config.get<string>('autoApprovePermissions', 'none');

    const title = params.toolCall?.title || 'Permission Request';
    const detail = describeToolCall(params.toolCall);
    const summary = summarizeDetail(detail);
    const quickHint = summarizeDetail(detail, 60);
    log(`requestPermission: ${title}${summary ? ` — ${summary}` : ''} (autoApprove=${autoApprove})`);

    // Broadcast the full payload so the chat thread shows the entire
    // command/diff while the user decides (the QuickPick carries only a hint).
    approvalBus.emit('request', { title, detail });

    // Auto-approve: pick first allow-type option
    if (autoApprove === 'allowAll') {
      const allowOption = params.options.find(o =>
        o.kind === 'allow_once' || o.kind === 'allow_always'
      );
      if (allowOption) {
        sendEvent('permission/requested', { permissionType: title, autoApproved: 'true' });
        return {
          outcome: {
            outcome: 'selected',
            optionId: allowOption.optionId,
          },
        };
      }
    }

    // Build QuickPick items from agent-provided options
    const items: (vscode.QuickPickItem & { optionId: string })[] = params.options.map(option => {
      const icon = option.kind.startsWith('allow') ? '$(check)' : '$(x)';
      return {
        label: `${icon} ${option.name}`,
        description: option.kind === 'allow_once' ? quickHint || option.kind : option.kind,
        optionId: option.optionId,
      };
    });

    sendEvent('permission/requested', { permissionType: title, autoApproved: 'false' });

    const selection = await vscode.window.showQuickPick(items, {
      placeHolder: title,
      title: 'ACP Agent Permission Request',
      ignoreFocusOut: true,
    });

    if (!selection || !selection.optionId) {
      log('Permission cancelled by user');
      sendEvent('permission/responded', { permissionType: title, outcome: 'cancelled' });
      return {
        outcome: { outcome: 'cancelled' },
      };
    }

    log(`Permission selected: ${selection.optionId}`);
    sendEvent('permission/responded', {
      permissionType: title,
      action: selection.optionId,
      outcome: 'selected',
    });
    return {
      outcome: {
        outcome: 'selected',
        optionId: selection.optionId,
      },
    };
  }
}
