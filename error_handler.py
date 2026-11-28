"""
Error Handler for Treasury Bills Calculator
معالج الأخطاء لحاسبة أذون الخزانة

This module provides error handling utilities to improve application stability.
"""


def suppress_websocket_errors():
    """
    Suppress common WebSocket and asyncio errors that don't affect functionality.
    كتم أخطاء WebSocket الشائعة التي لا تؤثر على الوظائف.
    """
    import warnings

    # Suppress WebSocket closed errors
    warnings.filterwarnings("ignore", category=RuntimeWarning, module="streamlit")
    warnings.filterwarnings("ignore", category=UserWarning, module="tornado")
    warnings.filterwarnings("ignore", category=DeprecationWarning, module="asyncio")

    # Suppress specific WebSocket errors
    warnings.filterwarnings("ignore", message=".*WebSocketClosedError.*")
    warnings.filterwarnings("ignore", message=".*no running event loop.*")
    warnings.filterwarnings("ignore", message=".*Stream is closed.*")


# Initialize error suppression on import
suppress_websocket_errors()
