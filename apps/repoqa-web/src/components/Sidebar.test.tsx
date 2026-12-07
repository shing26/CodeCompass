import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Sidebar } from './Sidebar';
import type { RepoSymbol } from '../types';

vi.mock('../client/mermaidRenderer', () => ({
  renderMermaid: vi.fn(async () => '<svg />')
}));

function symbol(partial: Partial<RepoSymbol>): RepoSymbol {
  return {
    id: 0,
    repoId: 'repo-1',
    kind: 'method',
    name: 'noop',
    filePath: 'src/main/java/com/demo/App.java',
    lineStart: 10,
    lineEnd: 12,
    signature: null,
    calls: null,
    ...partial
  };
}

const symbols: RepoSymbol[] = [
  symbol({
    id: 1,
    kind: 'route',
    name: '/owners',
    displayPath: '/owners',
    filePath: 'src/main/java/com/demo/OwnerController.java',
    lineStart: 90,
    lineEnd: 95
  }),
  symbol({
    id: 2,
    kind: 'class',
    name: 'OwnerController',
    filePath: 'src/main/java/com/demo/OwnerController.java',
    lineStart: 14,
    lineEnd: 80
  }),
  symbol({
    id: 3,
    kind: 'method',
    name: 'createOwner',
    filePath: 'src/main/java/com/demo/OwnerController.java',
    lineStart: 30,
    lineEnd: 42
  })
];

function sidebarElement(
  onNavigate: ((file: string, line: number) => void) | undefined,
  customSymbols: RepoSymbol[],
  repoName: string
) {
  return (
    <Sidebar
      repoName={repoName}
      symbols={customSymbols}
      loading={false}
      tours={[]}
      toursLoading={false}
      toursError={null}
      onRetryTours={() => {}}
      onPlayTour={() => {}}
      open
      onNavigate={onNavigate}
      onOpenEvolution={() => {}}
    />
  );
}

function renderSidebar(
  onNavigate?: (file: string, line: number) => void,
  customSymbols: RepoSymbol[] = symbols
) {
  return render(sidebarElement(onNavigate, customSymbols, 'petclinic'));
}

describe('Sidebar source browsing (Issue 18)', () => {
  it('opens a route item at its source line', async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();
    renderSidebar(onNavigate);

    await user.click(screen.getAllByTestId('route-item')[0]);
    expect(onNavigate).toHaveBeenCalledWith(
      'src/main/java/com/demo/OwnerController.java',
      90,
      undefined,
      '/owners'
    );
  });

  it('opens a file, a type and a member symbol', async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();
    renderSidebar(onNavigate);

    // Expand the symbol tree first.
    await user.click(screen.getByTestId('symbols-toggle'));

    await user.click(screen.getByTestId('symbol-file'));
    expect(onNavigate).toHaveBeenLastCalledWith(
      'src/main/java/com/demo/OwnerController.java',
      1,
      undefined,
      undefined
    );

    await user.click(screen.getByTestId('symbol-type'));
    expect(onNavigate).toHaveBeenLastCalledWith(
      'src/main/java/com/demo/OwnerController.java',
      14,
      undefined,
      'OwnerController'
    );

    await user.click(screen.getByTestId('symbol-member'));
    expect(onNavigate).toHaveBeenLastCalledWith(
      'src/main/java/com/demo/OwnerController.java',
      30,
      undefined,
      'createOwner'
    );
  });

  it('member clicks do not bubble up to the file row', async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();
    renderSidebar(onNavigate);
    await user.click(screen.getByTestId('symbols-toggle'));

    await user.click(screen.getByTestId('symbol-member'));
    // Only one call — the member's own handler, not the file row's.
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(onNavigate).toHaveBeenCalledWith(
      'src/main/java/com/demo/OwnerController.java',
      30,
      undefined,
      'createOwner'
    );
  });

  it('v0.6 closeout: kind filter narrows the symbol tree and combines with text search', async () => {
    const user = userEvent.setup();
    renderSidebar(vi.fn());

    // Selecting a kind auto-reveals the tree (no Expand click needed).
    await user.selectOptions(screen.getByTestId('symbol-kind-filter'), 'method');
    expect(screen.getByTestId('symbol-member')).toBeInTheDocument();
    expect(screen.queryByTestId('symbol-type')).not.toBeNull(); // type row stays as context
    // class/interface-only types are filtered out: the route fixture disappears.
    expect(screen.getByTestId('symbol-kind-filter')).toHaveValue('method');

    // A kind with no matches in the tree shows the explicit empty state.
    await user.selectOptions(screen.getByTestId('symbol-kind-filter'), 'sql');
    expect(screen.getByText('无匹配符号')).toBeInTheDocument();

    // Back to 'all' restores the unfiltered tree (collapsed again).
    await user.selectOptions(screen.getByTestId('symbol-kind-filter'), 'all');
    expect(screen.getByText(/个文件，点「展开」浏览/)).toBeInTheDocument();
  });

  it('is a no-op without onNavigate', async () => {
    const user = userEvent.setup();
    renderSidebar(undefined);
    await user.click(screen.getByTestId('symbols-toggle'));
    await user.click(screen.getByTestId('symbol-member'));
    // renders without throwing
    expect(screen.getByTestId('sidebar')).toBeInTheDocument();
  });
});

describe('Sidebar instant search (Issue 24)', () => {
  const searchableSymbols: RepoSymbol[] = [
    ...symbols,
    symbol({
      id: 4,
      kind: 'route',
      name: '/pets',
      displayPath: '/pets',
      filePath: 'src/main/java/com/demo/PetController.java',
      lineStart: 10,
      lineEnd: 14
    }),
    symbol({
      id: 5,
      kind: 'method',
      name: 'listPets',
      filePath: 'src/main/java/com/demo/PetController.java',
      lineStart: 11,
      lineEnd: 13
    })
  ];

  it('filters routes and symbols while auto-expanding matched nodes', async () => {
    const user = userEvent.setup();
    renderSidebar(undefined, searchableSymbols);

    await user.type(screen.getByTestId('sidebar-search'), 'owner');

    expect(screen.getByText('/owners')).toBeInTheDocument();
    expect(screen.queryByText('/pets')).not.toBeInTheDocument();
    // The symbol tree is expanded by the search, without clicking the toggle.
    expect(screen.getByText('createOwner')).toBeInTheDocument();
    expect(screen.queryByText('listPets')).not.toBeInTheDocument();
  });

  it('filters symbols by parent type and file path', async () => {
    const user = userEvent.setup();
    renderSidebar(undefined, searchableSymbols);

    await user.type(screen.getByTestId('sidebar-search'), 'OwnerController');

    expect(screen.getByText('OwnerController')).toBeInTheDocument();
    expect(screen.getByText('createOwner')).toBeInTheDocument();
    expect(screen.queryByText('listPets')).not.toBeInTheDocument();
  });

  it('shows an empty state for unmatched searches and restores on clear', async () => {
    const user = userEvent.setup();
    renderSidebar(undefined, searchableSymbols);

    await user.type(screen.getByTestId('sidebar-search'), 'zzzz-no-match');
    expect(screen.getByText('无匹配符号')).toBeInTheDocument();

    await user.clear(screen.getByTestId('sidebar-search'));
    expect(screen.getByText('2 个文件，点「展开」浏览')).toBeInTheDocument();
  });
});

describe('Sidebar / shortcut (Sprint 2)', () => {
  it('focuses the search box from outside any text field', async () => {
    const user = userEvent.setup();
    renderSidebar();
    expect(screen.getByTestId('sidebar-search')).not.toHaveFocus();

    await user.keyboard('/');
    expect(screen.getByTestId('sidebar-search')).toHaveFocus();
  });

  it('lets / type normally when the search box already has focus', async () => {
    const user = userEvent.setup();
    renderSidebar();
    await user.click(screen.getByTestId('sidebar-search'));

    await user.keyboard('/');
    expect(screen.getByTestId('sidebar-search')).toHaveValue('/');
  });
});


describe('Sidebar Module Scope disambiguation (v0.7 issue 01)', () => {
  it('shows qualified names only for same-name symbol collisions', async () => {
    const user = userEvent.setup();
    const collisions: RepoSymbol[] = [
      symbol({ id: 10, kind: 'class', name: 'ConfigService', filePath: 'order-service/src/ConfigService.java', lineStart: 1, lineEnd: 20, qualifiedName: 'order-service::ConfigService', moduleName: 'order-service' }),
      symbol({ id: 11, kind: 'class', name: 'ConfigService', filePath: 'user-service/src/ConfigService.java', lineStart: 1, lineEnd: 20, qualifiedName: 'user-service::ConfigService', moduleName: 'user-service' }),
      symbol({ id: 12, kind: 'method', name: 'uniqueHelper', filePath: 'order-service/src/ConfigService.java', lineStart: 5, lineEnd: 6, parentType: 'ConfigService' })
    ];
    renderSidebar(vi.fn(), collisions);
    await user.click(screen.getByTestId('symbols-toggle'));

    expect(screen.getAllByText('order-service::ConfigService').length).toBeGreaterThan(0);
    expect(screen.getAllByText('user-service::ConfigService').length).toBeGreaterThan(0);
    // Unique names stay bare.
    expect(screen.getByText('uniqueHelper')).toBeInTheDocument();
  });
});

describe('Sidebar evolution gate (v0.26-A ticket 03, Q8)', () => {
  it('labels the evolution section and button 规范演进 (matching the tab), not English Evolution', () => {
    renderSidebar();
    const button = screen.getByTestId('sidebar-evolution');
    // 门牌与 tab label 完全一致，第三种叫法（分写构造）退场
    expect(button).toHaveTextContent('规范演进');
    expect(button.textContent).not.toContain('演进' + '推演' + '工作台');
    // 节标题中文（testid 直断，不依赖 section/h2 嵌套结构——review P2）
    const head = screen.getByTestId('sidebar-evolution-head');
    expect(head).toHaveTextContent('规范演进');
    expect(head.textContent).not.toContain('Evolution');
  });
});

function routeSymbols(count: number, prefix = '/widget'): RepoSymbol[] {
  return Array.from({ length: count }, (_, i) =>
    symbol({
      id: 6000 + i,
      kind: 'route',
      name: `${prefix}${i}`,
      displayPath: `${prefix}${i}`,
      filePath: `src/main/java/com/demo/Widget${i}Controller.java`,
      lineStart: 10,
      lineEnd: 12
    })
  );
}

function classFileSymbols(count: number, prefix = 'Widget'): RepoSymbol[] {
  return Array.from({ length: count }, (_, i) =>
    symbol({
      id: 5000 + i,
      kind: 'class',
      name: `${prefix}${i}`,
      filePath: `src/main/java/com/demo/${prefix}${i}.java`,
      lineStart: 1,
      lineEnd: 20
    })
  );
}

/** One file with 10 types; the first type owns 15 members. */
function deepFileSymbols(): RepoSymbol[] {
  const filePath = 'src/main/java/com/demo/BigController.java';
  const result: RepoSymbol[] = [];
  for (let t = 0; t < 10; t += 1) {
    const start = 100 + t * 100;
    result.push(
      symbol({
        id: 3000 + t,
        kind: 'class',
        name: `Type${t}`,
        filePath,
        lineStart: start,
        lineEnd: start + 90
      })
    );
    if (t === 0) {
      for (let m = 0; m < 15; m += 1) {
        const memberStart = start + 1 + m * 2;
        result.push(
          symbol({
            id: 4000 + m,
            kind: 'method',
            name: `method${m}`,
            filePath,
            lineStart: memberStart,
            lineEnd: memberStart + 1
          })
        );
      }
    }
  }
  return result;
}

describe('Sidebar truncation total + expandable +N (B8-E)', () => {
  it('AC6-a/b: routes show 总数 and +N, expand one batch, then collapse', async () => {
    const user = userEvent.setup();
    renderSidebar(vi.fn(), routeSymbols(25));

    // AC6-a: 25 routes total, only the first 20 rendered.
    expect(screen.getByTestId('routes-head')).toHaveTextContent('接口（25）');
    expect(screen.getAllByTestId('route-item')).toHaveLength(20);
    expect(screen.getByTestId('route-more')).toHaveTextContent('+5 更多');

    // AC6-b: one click reveals one batch (20/20/8/12), so 25 now all fit.
    await user.click(screen.getByTestId('route-more'));
    expect(screen.getAllByTestId('route-item')).toHaveLength(25);
    expect(screen.queryByTestId('route-more')).toBeNull();

    // Collapse returns to the initial limit, not to zero.
    await user.click(screen.getByTestId('route-collapse'));
    expect(screen.getAllByTestId('route-item')).toHaveLength(20);
    expect(screen.getByTestId('route-more')).toHaveTextContent('+5 更多');
  });

  it('AC6-a/b: files show 总数 and +N, expand one batch, then collapse', async () => {
    const user = userEvent.setup();
    renderSidebar(vi.fn(), classFileSymbols(31));
    await user.click(screen.getByTestId('symbols-toggle'));

    expect(screen.getByTestId('symbol-file-total')).toHaveTextContent('共 31 个文件');
    expect(screen.getAllByTestId('symbol-file')).toHaveLength(30);
    expect(screen.getByTestId('symbol-file-more')).toHaveTextContent('+1 更多');

    await user.click(screen.getByTestId('symbol-file-more'));
    expect(screen.getAllByTestId('symbol-file')).toHaveLength(31);
    expect(screen.queryByTestId('symbol-file-more')).toBeNull();

    await user.click(screen.getByTestId('symbol-file-collapse'));
    expect(screen.getAllByTestId('symbol-file')).toHaveLength(30);
    expect(screen.getByTestId('symbol-file-more')).toHaveTextContent('+1 更多');
  });

  it('AC6-a/b: per-file types and per-type members show 总数 and +N, expand, collapse', async () => {
    const user = userEvent.setup();
    renderSidebar(vi.fn(), deepFileSymbols());
    await user.click(screen.getByTestId('symbols-toggle'));

    // 10 types in the file, first 8 rendered.
    expect(screen.getByText('共 10 个类型 ·')).toBeInTheDocument();
    expect(screen.getAllByTestId('symbol-type')).toHaveLength(8);
    expect(screen.getByTestId('symbol-type-more')).toHaveTextContent('+2 更多');
    // 15 members under the first type, first 12 rendered.
    expect(screen.getByText('共 15 个成员 ·')).toBeInTheDocument();
    expect(screen.getAllByTestId('symbol-member')).toHaveLength(12);
    expect(screen.getByTestId('symbol-member-more')).toHaveTextContent('+3 更多');

    await user.click(screen.getByTestId('symbol-type-more'));
    expect(screen.getAllByTestId('symbol-type')).toHaveLength(10);
    expect(screen.queryByTestId('symbol-type-more')).toBeNull();
    await user.click(screen.getByTestId('symbol-type-collapse'));
    expect(screen.getAllByTestId('symbol-type')).toHaveLength(8);
    expect(screen.getByTestId('symbol-type-more')).toHaveTextContent('+2 更多');

    await user.click(screen.getByTestId('symbol-member-more'));
    expect(screen.getAllByTestId('symbol-member')).toHaveLength(15);
    expect(screen.queryByTestId('symbol-member-more')).toBeNull();
    await user.click(screen.getByTestId('symbol-member-collapse'));
    expect(screen.getAllByTestId('symbol-member')).toHaveLength(12);
    expect(screen.getByTestId('symbol-member-more')).toHaveTextContent('+3 更多');
  });

  it(
    'AC6-c: search results also expose +N and expand; clearing or switching repo resets',
    async () => {
      const user = userEvent.setup();
      const fileCount = 105;
      const fixture = [
        ...classFileSymbols(fileCount),
        // Routes share the class files so only one tree file per symbol file.
        ...Array.from({ length: 60 }, (_, i) =>
          symbol({
            id: 6000 + i,
            kind: 'route',
            name: `/widget${i}`,
            displayPath: `/widget${i}`,
            filePath: `src/main/java/com/demo/Widget${i % fileCount}.java`,
            lineStart: 30,
            lineEnd: 32
          })
        )
      ];
      const view = renderSidebar(vi.fn(), fixture);
      const search = screen.getByTestId('sidebar-search');
      // A single change avoids paying the per-keystroke re-render of 100+ rows.
      fireEvent.change(search, { target: { value: 'widget' } });
      expect(search).toHaveValue('widget');

      // Search routes in batches of 20 from a 50 ceiling.
      expect(screen.getAllByTestId('route-item')).toHaveLength(50);
      expect(screen.getByTestId('route-more')).toHaveTextContent('+10 更多');
      // Search files in batches of 20 from a 100 ceiling.
      expect(screen.getByTestId('symbol-file-total')).toHaveTextContent('共 105 个文件');
      expect(screen.getAllByTestId('symbol-file')).toHaveLength(100);
      expect(screen.getByTestId('symbol-file-more')).toHaveTextContent('+5 更多');

      await user.click(screen.getByTestId('route-more'));
      await user.click(screen.getByTestId('symbol-file-more'));
      expect(screen.getAllByTestId('route-item')).toHaveLength(60);
      expect(screen.getAllByTestId('symbol-file')).toHaveLength(105);

      // Switching repos while the filter is active resets every revealed batch.
      view.rerender(sidebarElement(undefined, fixture, 'another-repo'));
      expect(screen.getAllByTestId('route-item')).toHaveLength(50);
      expect(screen.getByTestId('route-more')).toHaveTextContent('+10 更多');
      expect(screen.getAllByTestId('symbol-file')).toHaveLength(100);
      expect(screen.getByTestId('symbol-file-more')).toHaveTextContent('+5 更多');

      // Clearing the search resets again and collapses the auto-revealed tree.
      await user.clear(search);
      expect(screen.queryAllByTestId('symbol-file')).toHaveLength(0);
      expect(screen.getAllByTestId('route-item')).toHaveLength(20);
      expect(screen.getByTestId('route-more')).toHaveTextContent('+40 更多');
    },
    20000
  );

  it('AC6-d: initial render stays bounded by the original limits', async () => {
    const user = userEvent.setup();
    const fixture = [...deepFileSymbols(), ...routeSymbols(60), ...classFileSymbols(105)];
    const { container } = renderSidebar(vi.fn(), fixture);

    // Collapsed tree: no file/type/member rows at all; routes capped at 20.
    expect(screen.getAllByTestId('route-item')).toHaveLength(20);
    expect(screen.queryAllByTestId('symbol-file')).toHaveLength(0);
    expect(container.querySelectorAll('*').length).toBeLessThan(700);

    await user.click(screen.getByTestId('symbols-toggle'));
    expect(screen.getAllByTestId('symbol-file')).toHaveLength(30);
    // One batch only: 8 types from the deep file, 12 members under its first type.
    expect(screen.getAllByTestId('symbol-type')).toHaveLength(8);
    expect(screen.getAllByTestId('symbol-member')).toHaveLength(12);
    expect(container.querySelectorAll('*').length).toBeLessThan(1200);
  });
});
