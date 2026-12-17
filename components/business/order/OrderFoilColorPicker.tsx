'use client';

import { foilColorChoiceLabel } from '@/lib/order/foil-colors';
import { foilColorIdentity, uniqueFoilColors } from '@/lib/order/foil-color-identity';

import { useState } from 'react';
import type { OrderItemPricingRoute } from '@/generated/prisma/enums';
import { Button } from '@/components/ui/button';
import { MAX_ORDER_ITEM_FOIL_COLORS_PER_SIDE } from '@/lib/order/pricing-route';

type FoilSides = { front: string[]; back: string[] };

/** 已保存的彩印款没有烫金时，不能通过修改增加烫金工艺。 */
export function isPlainColorPrint(pricingRoute: OrderItemPricingRoute, saved: FoilSides): boolean {
  return pricingRoute === 'COLOR_PRINT' && saved.front.length + saved.back.length === 0;
}

/** 修改已保存款式某一面的烫金颜色；管理员编辑和销售修改申请使用相同的可选范围。 */
export function OrderItemFoilSidePicker({
  side,
  label,
  pricingRoute,
  saved,
  selected,
  catalog,
  disabled,
  onChange,
}: {
  side: keyof FoilSides;
  label: string;
  pricingRoute: OrderItemPricingRoute;
  saved: FoilSides;
  selected: FoilSides;
  catalog: readonly string[];
  disabled: boolean;
  onChange: (colors: string[]) => void;
}) {
  const current = selected[side];
  const plainPrint = isPlainColorPrint(pricingRoute, saved);
  // 专版烫金只烫正面：不能新增反面；历史上已存的反面色仍可清除，否则整单无法再核价保存。
  const clearOnly = side === 'back' && pricingRoute === 'CUSTOM_SINGLE_FLAT_FOIL';
  return (
    <OrderFoilColorPicker
      label={label}
      allowNone={plainPrint || selected[side === 'front' ? 'back' : 'front'].length > 0}
      collapsedCount={side === 'front' ? 2 : 1}
      selected={current}
      options={clearOnly ? current : [...saved[side], ...catalog]}
      disabled={disabled || plainPrint || (clearOnly && current.length === 0)}
      onChange={onChange}
    />
  );
}

/** Uses the same material names as create-order; saved historical colors remain visible. */
function OrderFoilColorPicker({
  label,
  selected,
  options,
  disabled,
  allowNone = false,
  collapsedCount = 2,
  onChange,
}: {
  label: string;
  selected: string[];
  options: readonly string[];
  disabled: boolean;
  allowNone?: boolean;
  collapsedCount?: number;
  onChange: (colors: string[]) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const selectedIdentities = new Set(selected.map(foilColorIdentity));
  // Preserve every stored spelling until explicitly removed, but offer each new identity only once.
  const choices = [
    ...new Set(selected),
    ...uniqueFoilColors(options).filter((color) => !selectedIdentities.has(foilColorIdentity(color))),
  ];
  const visible = expanded
    ? choices
    : choices.filter(
        (color, index) => index < collapsedCount || selected.includes(color),
      );
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-1.5">
      {allowNone ? (
        <Button
          type="button"
          variant={selected.length === 0 ? 'selected' : 'outline'}
          aria-pressed={selected.length === 0}
          disabled={disabled}
          className="min-h-11 rounded-full px-3 text-xs"
          onClick={() => onChange([])}
        >
          不烫
        </Button>
      ) : null}
      {visible.map((color) => (
        <Button
          key={color}
          type="button"
          variant={selected.includes(color) ? 'selected' : 'outline'}
          aria-pressed={selected.includes(color)}
          disabled={
            disabled ||
            (!allowNone && selected.length === 1 && selected.includes(color)) ||
            (!selected.includes(color) &&
              selected.length >= MAX_ORDER_ITEM_FOIL_COLORS_PER_SIDE)
          }
          className="min-h-11 rounded-full px-3 text-xs"
          onClick={() =>
            onChange(
              selected.includes(color)
                ? selected.filter((value) => value !== color)
                : [...selected, color],
            )
          }
        >
          {foilColorChoiceLabel(color, selected)}
        </Button>
      ))}
      {choices.length > visible.length ? (
        <Button
          type="button"
          variant="ghost"
          className="min-h-11 px-2 text-xs"
          aria-label="更多颜色"
          aria-expanded={expanded}
          onClick={() => setExpanded(true)}
        >
          更多
        </Button>
      ) : null}
    </div>
  );
}
