import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Canvas } from './Canvas';
import type { Anchor, Repo } from '../types';

vi.mock('../client/mermaidRenderer', () => ({
  renderMermaid: vi.fn(async () => '<svg />')
}));

const readyRepo: Repo = {
  id: 'repo-1',
  name: 'petclinic',
  localPath: 'C:/projects/spring-petclinic',
  branch: 'main',
  status: 'ready',
  fileCount: 1,
  symbolCount: 1,
  createdAt: '2026-08-21T00:00:00.000Z',
  updatedAt: '2026-08-21T00:00:00.000Z'
};

function renderCanvas(props: Partial<Parameters<typeof Canvas>[0]> = {}) {
  return render(<Canvas repo={readyRepo} {...props} />);
}

describe('Canvas offline UX (Issue 18)', () => {
  it('shows the offline-mode hint with a repo loaded', () => {
    renderCanvas();
    expect(screen.getByTestId('offline-hint')).toBeInTheDocument();
  });

  it('renders the pinned back-to-dashboard entry and invokes the callback', async () => {
    const user = userEvent.setup();
    const onBackToDashboard = vi.fn();
    renderCanvas({ onBackToDashboard });

    const back = screen.getByTestId('canvas-back-to-dashboard');
    expect(back).toBeInTheDocument();
    await user.click(back);
    expect(onBackToDashboard).toHaveBeenCalledTimes(1);
  });

  it('omits the pinned entry when no callback is given', () => {
    renderCanvas();
    expect(screen.queryByTestId('canvas-back-to-dashboard')).not.toBeInTheDocument();
  });

  it('does not show the hint before a repo is connected', () => {
    renderCanvas({ repo: null });
    expect(screen.queryByTestId('offline-hint')).not.toBeInTheDocument();
  });
});

describe('Canvas onboarding copy (ticket 15, QA-06)', () => {
  it('names only current controls: 导入仓库 form and the six real tab labels', () => {
    renderCanvas({ repo: null });
    const guide = screen.getByTestId('empty-state');
    // 导入入口：v0.30 G3 中文化后桌面/窄屏同文案（原「+」窄屏形态随英文 chrome 退役）
    expect(guide).toHaveTextContent('导入仓库');
    expect(guide).not.toHaveTextContent('Import repo');
    // 视图名 = 现行六枚 tab 名
    expect(guide).toHaveTextContent('架构仪表盘');
    expect(guide).toHaveTextContent('架构问答');
    expect(guide).toHaveTextContent('变更审计');
    expect(guide).toHaveTextContent('Diff 影响面');
    expect(guide).toHaveTextContent('规范演进');
    // 8ac9bea 轮改名漏网的旧控件名不再出现（分写=copy-guard 封条自豁免）
    expect(guide.textContent).not.toContain('架构' + '指标');
    expect(guide.textContent).not.toContain('智能体' + '对话');
    expect(guide.textContent).not.toContain('对话页');
  });

  it('② uses the 两动词前置结构 with the read-only bottom line (v0.26-A ticket 01)', () => {
    renderCanvas({ repo: null });
    const text = screen.getByTestId('empty-state').textContent ?? '';
    // 存在性先行（review P1-3：indexOf 缺失返回 -1 会恒小于，动词退场时空过）
    expect(text).toContain('要方案');
    expect(text).toContain('问现状');
    // 动词前置：「要方案」紧邻其入口名之前、「问现状」亦然——新人 10 秒选对入口
    expect(text.indexOf('要方案')).toBeLessThan(text.indexOf('规范演进'));
    expect(text.indexOf('问现状')).toBeLessThan(text.indexOf('架构问答'));
    expect(text.indexOf('要方案')).toBeLessThan(text.indexOf('问现状')); // spec 清单 6 顺序
    // 底线声明随动词常驻；退场的旧收尾不再出现
    expect(text).toContain('引擎只读');
    expect(text).not.toContain('演进' + '推演');
  });
});

describe('Canvas sample project entry (v1.4 ticket 01)', () => {
  it('offers the one-click sample load in the empty state and invokes it', async () => {
    const user = userEvent.setup();
    const onLoadSample = vi.fn();
    renderCanvas({ repo: null, onLoadSample });
    const button = screen.getByTestId('empty-load-sample');
    expect(button).toHaveTextContent('载入示例项目');
    await user.click(button);
    expect(onLoadSample).toHaveBeenCalledTimes(1);
  });

  it('omits the sample entry once a repo is connected or the callback is absent', () => {
    renderCanvas({ onLoadSample: vi.fn() });
    expect(screen.queryByTestId('empty-load-sample')).not.toBeInTheDocument();
    renderCanvas({ repo: null });
    expect(screen.queryByTestId('empty-load-sample')).not.toBeInTheDocument();
  });
});

describe('Canvas topology flow cards (Issue 31)', () => {
  const anchors: Anchor[] = [
    { file: 'src/main/java/OrderController.java', line: 10, symbol: 'listOrders' },
    { file: 'src/main/java/OrderService.java', line: 20, symbol: 'findOrders' },
    { file: 'src/main/resources/OrderMapper.xml', line: 30, symbol: 'findAll' }
  ];

  it('renders Caller/Target/Callee cards from the latest trace anchors', () => {
    renderCanvas({ anchors });

    expect(screen.getAllByTestId('flow-card')).toHaveLength(3);
    expect(screen.getByTestId('selected-node')).toHaveTextContent('listOrders');
    expect(screen.getByTestId('affected-count')).toHaveTextContent('3 受影响');
    expect(screen.getAllByTestId('flow-arrow')).toHaveLength(2);
    expect(screen.getByText('调用方')).toBeInTheDocument();
    expect(screen.getByText('被调方')).toBeInTheDocument();
  });

  it('falls back to the repo name and the skeleton before a trace resolves', () => {
    renderCanvas();
    expect(screen.getByTestId('selected-node')).toHaveTextContent('petclinic');
    expect(screen.getByTestId('flow-skeleton')).toBeInTheDocument();
    expect(screen.queryByTestId('flow-card')).not.toBeInTheDocument();
  });

  // v1.5 票 04（R5-13 剩余半）— 链路解析完成但零锚点：骨架屏换兜底文案。
  it('renders the deterministic empty-trace copy instead of the skeleton once a trace resolved empty', () => {
    renderCanvas({ traceEmpty: true });
    expect(screen.queryByTestId('flow-skeleton')).not.toBeInTheDocument();
    const empty = screen.getByTestId('flow-empty');
    expect(empty).toHaveTextContent('没有解析到任何静态调用边');
    expect(empty).toHaveTextContent('分析边界');
  });

  it('keeps the skeleton while the trace is still resolving (traceEmpty=false)', () => {
    renderCanvas({ traceEmpty: false });
    expect(screen.getByTestId('flow-skeleton')).toBeInTheDocument();
    expect(screen.queryByTestId('flow-empty')).not.toBeInTheDocument();
  });
});

/* B6-CC — 无 Top API 的仓库：这是与「链路解析完成但零锚点」不同的另一种
 * 「零链路」原因，两种空态共用 flow-empty 测试锚点，但文案与判据不得混用。 */
describe('Canvas no-Top-API empty state (B6-CC)', () => {
  it('shows the deterministic no-Top-API empty state instead of a permanent skeleton', () => {
    renderCanvas({ noTopApi: true });
    expect(screen.queryByTestId('flow-skeleton')).not.toBeInTheDocument();
    const empty = screen.getByTestId('flow-empty');
    expect(empty).toHaveAttribute('data-empty-reason', 'no-top-api');
    expect(empty).toHaveTextContent('Top API');
    expect(empty).toHaveTextContent('手动发起追踪');
    // 不得复用「已发起追踪后零锚点」的结论——那是发起之后的结果，不是本原因。
    expect(empty).not.toHaveTextContent('没有解析到任何静态调用边');
  });

  it('does not borrow the no-Top-API copy once a trace resolved empty', () => {
    renderCanvas({ noTopApi: true, traceEmpty: true });
    const empty = screen.getByTestId('flow-empty');
    expect(empty).toHaveAttribute('data-empty-reason', 'empty-trace');
    expect(empty).toHaveTextContent('没有解析到任何静态调用边');
    expect(empty).not.toHaveTextContent('Top API');
  });

  it('keeps the skeleton while neither empty cause applies', () => {
    renderCanvas({ noTopApi: false, traceEmpty: false });
    expect(screen.getByTestId('flow-skeleton')).toBeInTheDocument();
    expect(screen.queryByTestId('flow-empty')).not.toBeInTheDocument();
  });
});

describe('Canvas Top API focus flash (v0.7 issue 12)', () => {
  it('flashes the start flow card once when a trace lands', () => {
    renderCanvas({
      anchors: [
        { file: 'src/main/java/OrderController.java', line: 10, symbol: 'listOrders' },
        { file: 'src/main/java/OrderService.java', line: 20, symbol: 'findOrders' }
      ]
    });
    const cards = screen.getAllByTestId('flow-card');
    expect(cards[0].className).toContain('focus-flash');
    expect(cards[1].className).not.toContain('focus-flash');
  });
});

describe('Canvas external focus request (v0.11 Stage 3)', () => {
  it('flashes the flow card matching the requested symbol', () => {
    renderCanvas({
      anchors: [
        { file: 'src/main/java/OrderController.java', line: 10, symbol: 'listOrders' },
        { file: 'src/main/java/OrderService.java', line: 20, symbol: 'findOrders' }
      ],
      focusRequest: { symbol: 'findOrders', requestId: 1 }
    });
    const cards = screen.getAllByTestId('flow-card');
    expect(cards[0].className).not.toContain('focus-flash');
    expect(cards[1].className).toContain('focus-flash');
  });
});

describe('Canvas live trace strip (v0.11 Stage 4)', () => {
  it('hides the strip when no trace steps are given', () => {
    renderCanvas({ anchors: [{ file: 'A.java', line: 1, symbol: 'a' }] });
    expect(screen.queryByTestId('trace-strip')).not.toBeInTheDocument();
  });

  it('steps through trace steps and navigates the Inspector', async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();
    renderCanvas({
      anchors: [{ file: 'A.java', line: 1, symbol: 'a' }],
      traceSteps: [
        { file: 'src/main/java/Controller.java', line: 10, symbol: 'listOrders', status: 'VERIFIED' },
        {
          file: 'src/main/java/Service.java',
          line: 20,
          symbol: 'findOrders',
          status: 'VERIFIED',
          httpMethod: 'GET'
        },
        { file: 'src/main/java/Mapper.java', line: 30, symbol: 'findAll', status: 'BROKEN' }
      ],
      onNavigate
    });

    const strip = screen.getByTestId('trace-strip');
    expect(strip).toBeInTheDocument();
    // Starts at step 1 of 3.
    expect(screen.getByTestId('trace-step-label')).toHaveTextContent('步骤 1/3');

    await user.click(screen.getByTestId('trace-step-next'));
    expect(screen.getByTestId('trace-step-label')).toHaveTextContent('步骤 2/3');
    expect(screen.getByTestId('trace-step-label')).toHaveTextContent('GET');
    expect(onNavigate).toHaveBeenLastCalledWith('src/main/java/Service.java', 20, undefined, 'findOrders');

    await user.click(screen.getByTestId('trace-step-next'));
    expect(screen.getByTestId('trace-step-label')).toHaveTextContent('步骤 3/3');
    expect(screen.getByTestId('trace-step-label')).toHaveTextContent('断链');
    expect(onNavigate).toHaveBeenLastCalledWith('src/main/java/Mapper.java', 30, undefined, 'findAll');

    // The Next button is disabled at the final step.
    expect(screen.getByTestId('trace-step-next')).toBeDisabled();

    await user.click(screen.getByTestId('trace-step-prev'));
    expect(screen.getByTestId('trace-step-label')).toHaveTextContent('步骤 2/3');
  });
});

describe('v1.2 票 08（R4-7）链路来源标注', () => {
  const anchors = [{ file: 'A.java', line: 1, symbol: 'a' }];

  it('labels the auto-sample chain so it is no longer an unexplained trace', () => {
    renderCanvas({ anchors, traceOrigin: 'auto-topapi' });
    expect(screen.getByTestId('trace-origin')).toHaveTextContent('自动示例：首条 Top API');
  });

  it('names the dashboard entry and the hub as their own origins', () => {
    const { unmount } = renderCanvas({ anchors, traceOrigin: 'dashboard-entry' });
    expect(screen.getByTestId('trace-origin')).toHaveTextContent('来自架构仪表盘的入口');
    unmount();
    renderCanvas({ anchors, traceOrigin: 'overview-hub' });
    expect(screen.getByTestId('trace-origin')).toHaveTextContent('来自这里的枢纽符号');
  });

  it('shows no origin row while no chain is on the canvas', () => {
    renderCanvas({ traceOrigin: 'auto-topapi' });
    expect(screen.queryByTestId('trace-origin')).not.toBeInTheDocument();
  });

  it('omits the overview layer unless the data plumbing is wired', () => {
    renderCanvas({ anchors });
    expect(screen.queryByTestId('repo-overview')).not.toBeInTheDocument();
  });
});

/* v1.2.x（Round5 用户报障「很多仓库到最后一跳都有断链」）— 止于仓库外 ≠ 断链。
 *
 * 绝大多数仓的链路最后一跳都是 `super.x()`（JDK 父类方法）、`useState()`
 * （React 运行时）这类仓库外调用：代码完全正常，静态分析看不见外部所以到此为止。
 * 此前一律显示红色「断链」，让正常代码看起来像坏了。 */
describe('v1.2.x（Round5）止于外部调用不标断链', () => {
  const anchors = [{ file: 'A.java', line: 1, symbol: 'a' }];

  it('shows 「止于外部调用」 for an EXTERNAL hop', async () => {
    const user = userEvent.setup();
    renderCanvas({
      anchors,
      traceSteps: [
        { file: 'src/Wrapper.java', line: 65, symbol: 'getHeader', status: 'VERIFIED' },
        { file: 'src/Wrapper.java', line: 66, symbol: 'getHeader', status: 'EXTERNAL' }
      ]
    });
    // 轨迹条默认停在第 1 步，终止跳在第 2 步
    await user.click(screen.getByTestId('trace-step-next'));
    const label = screen.getByTestId('trace-step-label');
    expect(label).toHaveTextContent('止于外部调用');
    expect(label).not.toHaveTextContent('断链');
  });

  it('still says 断链 for a genuinely unresolved hop', async () => {
    const user = userEvent.setup();
    renderCanvas({
      anchors,
      traceSteps: [
        { file: 'src/Wrapper.java', line: 65, symbol: 'getHeader', status: 'VERIFIED' },
        { file: 'src/Wrapper.java', line: 66, symbol: 'mystery', status: 'BROKEN' }
      ]
    });
    await user.click(screen.getByTestId('trace-step-next'));
    const label = screen.getByTestId('trace-step-label');
    expect(label).toHaveTextContent('断链');
    expect(label).not.toHaveTextContent('止于外部调用');
  });
});

/* 证据面（codecompass-surface-20261201）— 链路证据条：
 * 当前跳必须同时给出符号名、相对路径、起止行号，且可直接跳到源码。 */
describe('证据面：链路证据条（codecompass-surface-20261201）', () => {
  const anchors = [{ file: 'A.java', line: 1, symbol: 'a' }];
  const secondStep = {
    file: 'src/main/java/Mapper.java',
    line: 30,
    symbol: 'findAll',
    status: 'BROKEN' as const
  };

  it('renders symbol, relative path and the start-end line range', () => {
    renderCanvas({
      anchors,
      traceSteps: [
        {
          file: 'src/main/java/OrderService.java',
          line: 120,
          lineEnd: 138,
          symbol: 'findOrders',
          status: 'VERIFIED'
        },
        secondStep
      ]
    });
    const evidence = screen.getByTestId('trace-step-evidence');
    expect(evidence).toBeInTheDocument();
    expect(evidence).toHaveTextContent('findOrders');
    expect(evidence).toHaveTextContent('src/main/java/OrderService.java:120-138');
  });

  it('renders a single line number when the hop has no lineEnd', () => {
    renderCanvas({
      anchors,
      traceSteps: [
        { file: 'src/main/java/Mapper.java', line: 30, symbol: 'findAll', status: 'BROKEN' },
        secondStep
      ]
    });
    expect(screen.getByTestId('trace-step-evidence')).toHaveTextContent(
      'src/main/java/Mapper.java:30'
    );
  });

  it('navigates through the existing Inspector channel with file, line, lineEnd and symbol', async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();
    renderCanvas({
      anchors,
      traceSteps: [
        {
          file: 'src/main/java/OrderService.java',
          line: 120,
          lineEnd: 138,
          symbol: 'findOrders',
          status: 'VERIFIED'
        },
        secondStep
      ],
      onNavigate
    });
    await user.click(screen.getByTestId('trace-step-evidence'));
    expect(onNavigate).toHaveBeenCalledWith(
      'src/main/java/OrderService.java',
      120,
      138,
      'findOrders'
    );
  });

  it('explains VERIFIED as a static, source-located result', () => {
    renderCanvas({
      anchors,
      traceSteps: [
        { file: 'src/A.java', line: 1, symbol: 'a', status: 'VERIFIED' },
        secondStep
      ]
    });
    expect(screen.getByTestId('trace-step-label')).toHaveTextContent('已验证');
    expect(screen.getByTestId('trace-step-status-note')).toHaveTextContent('静态可判定');
  });

  it('explains EXTERNAL as an analysis boundary, not a defect', () => {
    renderCanvas({
      anchors,
      traceSteps: [
        { file: 'src/A.java', line: 1, symbol: 'a', status: 'EXTERNAL' },
        secondStep
      ]
    });
    expect(screen.getByTestId('trace-step-label')).toHaveTextContent('止于外部调用');
    const note = screen.getByTestId('trace-step-status-note');
    expect(note).toHaveTextContent('分析边界');
    expect(note).toHaveTextContent('不是缺陷');
  });

  it('explains SUSPECT as a non-unique name without a pinning import', () => {
    renderCanvas({
      anchors,
      traceSteps: [
        { file: 'src/A.java', line: 1, symbol: 'a', status: 'SUSPECT' },
        secondStep
      ]
    });
    expect(screen.getByTestId('trace-step-label')).toHaveTextContent('存疑');
    const note = screen.getByTestId('trace-step-status-note');
    expect(note).toHaveTextContent('名字不唯一');
    expect(note).toHaveTextContent('import');
  });

  it('explains BROKEN as a parse failure', () => {
    renderCanvas({
      anchors,
      traceSteps: [
        { file: 'src/A.java', line: 1, symbol: 'a', status: 'BROKEN' },
        secondStep
      ]
    });
    expect(screen.getByTestId('trace-step-label')).toHaveTextContent('断链');
    expect(screen.getByTestId('trace-step-status-note')).toHaveTextContent('解析失败');
  });

  it('marks the step bar as a polite live region and announces the hop', () => {
    renderCanvas({
      anchors,
      traceSteps: [
        { file: 'src/A.java', line: 1, symbol: 'findOrders', status: 'VERIFIED' },
        secondStep
      ]
    });
    expect(screen.getByTestId('trace-step-bar')).toHaveAttribute('aria-live', 'polite');
    expect(screen.getByTestId('trace-step-announce')).toHaveTextContent(
      '第 1/2 跳：findOrders 已验证'
    );
  });
});

/* 证据面回归（round 2）— 单跳链路也必须给出 file:line 与状态解释：
 * 无静态出边的符号（纯函数）此前因 `length > 1` 判据整条证据条消失。 */
describe('证据面：单跳链路证据条（round 2）', () => {
  it('renders the evidence strip and explains the hop for a single-step trace', () => {
    renderCanvas({
      anchors: [{ file: 'src/solo.ts', line: 2, symbol: 'pureFn' }],
      traceSteps: [
        { file: 'src/solo.ts', line: 10, lineEnd: 12, symbol: 'pureFn', status: 'VERIFIED' }
      ]
    });
    const strip = screen.getByTestId('trace-strip');
    expect(strip).toBeInTheDocument();
    expect(screen.getByTestId('trace-step-label')).toHaveTextContent('步骤 1/1');
    expect(screen.getByTestId('trace-step-evidence')).toHaveTextContent('src/solo.ts:10-12');
    expect(screen.getByTestId('trace-step-status-note')).toHaveTextContent('静态可判定');
    expect(screen.getByTestId('trace-step-announce')).toHaveTextContent('第 1/1 跳：pureFn 已验证');
    // 首/末跳同时成立：两个导航按钮都禁用。
    expect(screen.getByTestId('trace-step-prev')).toBeDisabled();
    expect(screen.getByTestId('trace-step-next')).toBeDisabled();
  });
});
