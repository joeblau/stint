"use client";

import { Component, type ReactNode } from "react";

export default class Boundary extends Component<{
  children: ReactNode;
  onError?: (message: string) => void;
  fallback: ReactNode;
}, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: Error) { this.props.onError?.(error.message); }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}
