import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useCallback, useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ToolsMultiSelect } from '@/components/forms/agent-form/sections/tools-multi-select';
import type { Tool } from '@/lib/services';

const tools: Tool[] = [
  { id: '1', name: 'search', description: 'Search the web' } as Tool,
  { id: '2', name: 'calculator', description: 'Do math' } as Tool,
  { id: '3', name: 'weather' } as Tool,
];

function StatefulToolsMultiSelect({
  initial,
  onToggle,
}: {
  readonly initial: string[];
  readonly onToggle: (tool: Tool, checked: boolean) => void;
}) {
  const [selected, setSelected] = useState<string[]>(initial);
  const isToolSelected = useCallback(
    (name: string) => selected.includes(name),
    [selected],
  );
  const handleToggle = (tool: Tool, checked: boolean) => {
    onToggle(tool, checked);
    setSelected(prev =>
      checked ? [...prev, tool.name] : prev.filter(n => n !== tool.name),
    );
  };
  return (
    <>
      <ToolsMultiSelect
        availableTools={tools}
        isToolSelected={isToolSelected}
        onToggle={handleToggle}
      />
      <ul aria-label="approval rows">
        {selected.map(name => (
          <li key={name}>{name}</li>
        ))}
      </ul>
    </>
  );
}

function approvalRows() {
  return screen
    .getByRole('list', { name: 'approval rows' })
    .querySelectorAll('li');
}

const noop = {
  isToolSelected: () => false,
  onToggle: vi.fn(),
};

describe('ToolsMultiSelect', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows the "Select tools" placeholder when nothing is selected', () => {
    render(<ToolsMultiSelect availableTools={tools} {...noop} />);
    expect(screen.getByPlaceholderText('Select tools')).toBeInTheDocument();
  });

  it('shows a loading placeholder while tools load', () => {
    render(<ToolsMultiSelect availableTools={[]} {...noop} toolsLoading />);
    expect(screen.getByPlaceholderText('Loading tools...')).toBeInTheDocument();
  });

  it('renders selected tools as chips and hides the placeholder', () => {
    render(
      <ToolsMultiSelect
        availableTools={tools}
        isToolSelected={name => name === 'search'}
        onToggle={vi.fn()}
      />,
    );
    expect(screen.getByText('search')).toBeInTheDocument();
    expect(
      screen.queryByPlaceholderText('Select tools'),
    ).not.toBeInTheDocument();
  });

  it('filters the list by name as the user types, then toggles on select', async () => {
    const onToggle = vi.fn();
    render(
      <ToolsMultiSelect
        availableTools={tools}
        isToolSelected={() => false}
        onToggle={onToggle}
      />,
    );

    const input = screen.getByLabelText('Select tools');
    await userEvent.click(input);
    await userEvent.type(input, 'calc');

    const option = await screen.findByText('calculator');
    expect(screen.queryByText('search')).not.toBeInTheDocument();

    await userEvent.click(option);
    expect(onToggle).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'calculator' }),
      true,
    );
  });

  it('renders a checkbox per option that reflects the selected state', async () => {
    render(
      <ToolsMultiSelect
        availableTools={tools}
        isToolSelected={name => name === 'search'}
        onToggle={vi.fn()}
      />,
    );

    const input = screen.getByLabelText('Select tools');
    await userEvent.click(input);
    await screen.findByText('calculator');

    // Combobox content renders in a portal, so query the whole document.
    const checkboxes = document.querySelectorAll('[data-slot="checkbox"]');
    expect(checkboxes).toHaveLength(tools.length);
    expect(
      document.querySelectorAll('[data-slot="checkbox"][data-state="checked"]'),
    ).toHaveLength(1);
  });

  it('caps visible chips at 4 and shows an overflow count', () => {
    const many: Tool[] = Array.from({ length: 6 }, (_, i) => ({
      id: String(i),
      name: `tool-${i}`,
    })) as Tool[];
    render(
      <ToolsMultiSelect
        availableTools={many}
        isToolSelected={() => true}
        onToggle={vi.fn()}
      />,
    );

    expect(screen.getByText('tool-0')).toBeInTheDocument();
    expect(screen.getByText('tool-3')).toBeInTheDocument();
    // 5th and 6th are collapsed into a "+2" overflow badge
    expect(screen.queryByText('tool-4')).not.toBeInTheDocument();
    expect(screen.getByText('2')).toBeInTheDocument();
  });

  it('renders unavailable tools and deletes them', async () => {
    const onDeleteUnavailable = vi.fn();
    render(
      <ToolsMultiSelect
        availableTools={tools}
        {...noop}
        unavailableTools={[{ id: '9', name: 'ghost-tool' } as Tool]}
        onDeleteUnavailable={onDeleteUnavailable}
      />,
    );

    expect(screen.getByText('ghost-tool')).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole('button', { name: /remove|delete|ghost-tool/i }),
    );
    expect(onDeleteUnavailable).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'ghost-tool' }),
    );
  });

  describe('Escape keeps the selection', () => {
    async function pressEscapeTwice() {
      await userEvent.keyboard('{Escape}');
      await waitFor(() =>
        expect(screen.queryByRole('listbox')).not.toBeInTheDocument(),
      );
      await userEvent.keyboard('{Escape}');
    }

    it('with an empty filter', async () => {
      const onToggle = vi.fn();
      render(
        <StatefulToolsMultiSelect
          initial={['search', 'calculator']}
          onToggle={onToggle}
        />,
      );

      await userEvent.click(screen.getByLabelText('Select tools'));
      await screen.findByRole('listbox');
      await pressEscapeTwice();

      expect(onToggle).not.toHaveBeenCalled();
      expect(approvalRows()).toHaveLength(2);
      expect(screen.getByLabelText('search')).toBeInTheDocument();
      expect(screen.getByLabelText('calculator')).toBeInTheDocument();
    });

    it('with a typed filter', async () => {
      const onToggle = vi.fn();
      render(
        <StatefulToolsMultiSelect
          initial={['search', 'calculator']}
          onToggle={onToggle}
        />,
      );

      const input = screen.getByLabelText('Select tools');
      await userEvent.click(input);
      await userEvent.type(input, 'wea');
      await screen.findByRole('option', { name: 'weather' });
      await pressEscapeTwice();

      expect(onToggle).not.toHaveBeenCalled();
      expect(approvalRows()).toHaveLength(2);
      expect(screen.getByLabelText('search')).toBeInTheDocument();
      expect(screen.getByLabelText('calculator')).toBeInTheDocument();
    });

    it('after toggling an option', async () => {
      const onToggle = vi.fn();
      render(
        <StatefulToolsMultiSelect
          initial={['search', 'calculator']}
          onToggle={onToggle}
        />,
      );

      const input = screen.getByLabelText('Select tools');
      await userEvent.click(input);
      await userEvent.type(input, 'wea');
      await userEvent.click(
        await screen.findByRole('option', { name: 'weather' }),
      );
      expect(onToggle).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'weather' }),
        true,
      );
      onToggle.mockClear();

      await pressEscapeTwice();

      expect(onToggle).not.toHaveBeenCalled();
      expect(approvalRows()).toHaveLength(3);
      expect(screen.getByLabelText('weather')).toBeInTheDocument();
    });
  });
});
