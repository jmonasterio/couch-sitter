#!/bin/bash
# Build script for Couch-Sitter
# Automatically updates service worker cache version

# Get current timestamp
TIMESTAMP=$(date +%Y%m%d-%H%M)

# Get git commit hash (short)
GIT_HASH=$(git rev-parse --short HEAD 2>/dev/null || echo "nogit")

# Use git hash if available, otherwise timestamp
CACHE_VERSION="${GIT_HASH}-${TIMESTAMP}"

echo "Building Couch-Sitter with cache version: $CACHE_VERSION"

# Update sw.js with new cache version
sed -i.bak "s/const CACHE_VERSION = '[^']*'/const CACHE_VERSION = '$CACHE_VERSION'/" sw.js

echo "✓ Service worker cache version updated to: $CACHE_VERSION"
echo "✓ Build complete!"
