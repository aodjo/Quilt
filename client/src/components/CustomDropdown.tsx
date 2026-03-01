import { useEffect, useRef, useState } from 'react';

export interface DropdownOption {
  value: string;
  label: string;
  disabled?: boolean;
}

interface CustomDropdownProps {
  value: string;
  options: DropdownOption[];
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  onChange: (value: string) => void;
}

export function CustomDropdown({
  value,
  options,
  placeholder = '선택',
  disabled = false,
  className = '',
  onChange,
}: CustomDropdownProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;

    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!rootRef.current?.contains(target)) {
        setOpen(false);
      }
    };

    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [open]);

  const selected = options.find((option) => option.value === value);

  const selectOption = (option: DropdownOption) => {
    if (option.disabled) return;
    onChange(option.value);
    setOpen(false);
  };

  return (
    <div
      className={`custom-dropdown ${className} ${disabled ? 'is-disabled' : ''} ${open ? 'is-open' : ''}`}
      ref={rootRef}
    >
      <button
        type="button"
        className="custom-dropdown-trigger"
        onClick={() => !disabled && setOpen((prev) => !prev)}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        <span className={`custom-dropdown-label ${selected ? '' : 'is-placeholder'}`}>
          {selected?.label || placeholder}
        </span>
        <span className={`custom-dropdown-caret ${open ? 'is-open' : ''}`}>▾</span>
      </button>

      {open && (
        <div className="custom-dropdown-menu" role="listbox">
          {options.length === 0 && (
            <div className="custom-dropdown-empty">선택 가능한 항목이 없습니다</div>
          )}
          {options.map((option) => (
            <button
              type="button"
              key={`${option.value}:${option.label}`}
              className={`custom-dropdown-item ${option.value === value ? 'is-selected' : ''}`}
              disabled={option.disabled}
              onClick={() => selectOption(option)}
            >
              {option.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
