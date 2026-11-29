import * as React from "react"
import { Select as SelectPrimitive } from "@base-ui/react/select"

import { cn } from "../../lib/utils"
import { inputClassName } from "./input"
import { menuContentClassName, menuItemClassName } from "./menu"

// shadcn Select (new-york) on the Base UI Select primitive: a styled popup list instead of the
// browser's own dropdown. Trigger = the shadcn field, content/items = the shadcn menu look.
export const selectTriggerClassName = cn(inputClassName, "ui-select-trigger cursor-pointer items-center justify-between gap-2 whitespace-nowrap text-left text-[13px] [&>span:first-child]:min-w-0 [&>span:first-child]:flex-1 [&>span:first-child]:truncate data-[popup-open]:ring-1 data-[popup-open]:ring-ring disabled:cursor-not-allowed disabled:opacity-50")

const SelectTrigger = React.forwardRef<HTMLButtonElement, React.ComponentProps<typeof SelectPrimitive.Trigger>>(
  ({ className, children, ...props }, ref) => (
    <SelectPrimitive.Trigger ref={ref} data-slot="select-trigger" className={cn(selectTriggerClassName, className)} {...props}>
      {children}
      <SelectPrimitive.Icon className="ui-select-chevron shrink-0 opacity-60">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
      </SelectPrimitive.Icon>
    </SelectPrimitive.Trigger>
  )
)
SelectTrigger.displayName = "SelectTrigger"

const SelectContent = React.forwardRef<HTMLDivElement, React.ComponentProps<typeof SelectPrimitive.Popup>>(
  ({ className, children, ...props }, ref) => (
    <SelectPrimitive.Portal>
      <SelectPrimitive.Positioner sideOffset={4} alignItemWithTrigger={false} collisionPadding={8} style={{ zIndex: 200 }}>
        <SelectPrimitive.Popup ref={ref} data-slot="select-content" className={cn(menuContentClassName, "ui-select-popup max-h-[min(320px,var(--available-height))] min-w-[var(--anchor-width)] overflow-y-auto", className)} {...props}>
          <SelectPrimitive.List>{children}</SelectPrimitive.List>
        </SelectPrimitive.Popup>
      </SelectPrimitive.Positioner>
    </SelectPrimitive.Portal>
  )
)
SelectContent.displayName = "SelectContent"

const SelectItem = React.forwardRef<HTMLDivElement, React.ComponentProps<typeof SelectPrimitive.Item>>(
  ({ className, children, ...props }, ref) => (
    <SelectPrimitive.Item ref={ref} data-slot="select-item" className={cn(menuItemClassName, "pr-8 data-[selected]:font-medium", className)} {...props}>
      <SelectPrimitive.ItemText className="truncate">{children}</SelectPrimitive.ItemText>
      <SelectPrimitive.ItemIndicator className="absolute right-2 flex size-3.5 items-center justify-center">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5" /></svg>
      </SelectPrimitive.ItemIndicator>
    </SelectPrimitive.Item>
  )
)
SelectItem.displayName = "SelectItem"

export { SelectTrigger, SelectContent, SelectItem }
export const SelectRoot = SelectPrimitive.Root
export const SelectValue = SelectPrimitive.Value
