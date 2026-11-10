import { useEffect, useState } from "react";

/** Returns `value`, but changes it at most once per `intervalMs`. The latest value is always delivered eventually. */
export function useThrottledValue<T>(value: T, intervalMs: number): T {
  const [throttledValue, setThrottledValue] = useState(value);
  const [updatedAt, setUpdatedAt] = useState(0);

  useEffect(
    function deliverLatestValue() {
      if (value === throttledValue) return;

      const timerId = window.setTimeout(
        function applyValue() {
          setThrottledValue(value);
          setUpdatedAt(Date.now());
        },
        Math.max(0, updatedAt + intervalMs - Date.now()),
      );

      return function cancelTimer() {
        window.clearTimeout(timerId);
      };
    },
    [value, throttledValue, updatedAt, intervalMs],
  );

  return throttledValue;
}
