import type { ReactNode } from 'react';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table.component';

/** One column of a {@link ConfigTable}: its header label and how to render a row's cell. */
interface ConfigTableColumn<T> {
  header: string;
  className?: string;
  cell: (row: T) => ReactNode;
}

/** Props for {@link ConfigTable}. */
export interface ConfigTableProps<T> {
  columns: ConfigTableColumn<T>[];
  rows: T[];
  /** Returns a stable React key for a row. */
  rowKey: (row: T) => string;
}

/** Column-driven table for a game's configuration rows, shared by the game detail page's cards. */
export function ConfigTable<T>({ columns, rows, rowKey }: ConfigTableProps<T>) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          {columns.map((column) => (
            <TableHead key={column.header}>{column.header}</TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow key={rowKey(row)}>
            {columns.map((column) => (
              <TableCell key={column.header} className={column.className}>
                {column.cell(row)}
              </TableCell>
            ))}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
