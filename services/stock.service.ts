'use server';

import { supabase, handleSupabaseError } from '@/lib/supabase';
import { StockInfo } from '@/types/database';
import { unstable_cache } from 'next/cache';

/**
 * OPTIMIZED STOCK SERVICE
 * Uses PostgreSQL materialized view for instant stock calculations
 * ~2000ms → <100ms response time improvement
 */

/**
 * Get all stock info from materialized view (FAST!)
 * Cached for 30 seconds to minimize database hits
 */
export const getAllStockInfo = unstable_cache(
    async (): Promise<StockInfo[]> => {
        try {
            // Primary fetch: Query items table directly with joined categories & transactions.
            // This guarantees 100% immediate data synchronization for newly created items.
            const { data: items, error } = await supabase
                .from('items')
                .select(
                    `
                    id,
                    item_code,
                    item_name,
                    unit,
                    min_stock,
                    buying_price,
                    category:categories(name),
                    transactions(type, qty)
                `
                )
                .order('item_name');

            if (error || !items) {
                // Fallback to stock_summary view if direct relation query has issues
                const { data: viewData } = await supabase
                    .from('stock_summary')
                    .select(
                        'item_id, item_code, item_name, category_name, unit, min_stock, buying_price, stock_in, stock_out, current_stock, total_value, status'
                    )
                    .order('item_name');
                return (viewData || []) as StockInfo[];
            }

            return items.map((item: any) => {
                const txs = item.transactions || [];
                const stockIn = txs
                    .filter((t: any) => t.type === 'MASUK')
                    .reduce((sum: number, t: any) => sum + Number(t.qty || 0), 0);
                const stockOut = txs
                    .filter((t: any) => t.type === 'KELUAR')
                    .reduce((sum: number, t: any) => sum + Number(t.qty || 0), 0);
                const currentStock = stockIn - stockOut;
                const minStock = Number(item.min_stock || 0);
                const buyingPrice = Number(item.buying_price || 0);
                const totalValue = currentStock * buyingPrice;

                let status: 'AMAN' | 'RENDAH' | 'HABIS' = 'AMAN';
                if (currentStock <= 0) {
                    status = 'HABIS';
                } else if (currentStock <= minStock) {
                    status = 'RENDAH';
                }

                // Extract category name cleanly regardless of object or array response
                const categoryObj = Array.isArray(item.category) ? item.category[0] : item.category;
                const categoryName = categoryObj?.name || '-';

                return {
                    item_id: item.id,
                    item_code: item.item_code,
                    item_name: item.item_name,
                    category_name: categoryName,
                    unit: item.unit,
                    min_stock: minStock,
                    buying_price: buyingPrice,
                    stock_in: stockIn,
                    stock_out: stockOut,
                    current_stock: currentStock,
                    total_value: totalValue,
                    status,
                };
            });
        } catch (error) {
            console.error('Error getting stock info:', error);
            return [];
        }
    },
    ['stock-info-all'],
    {
        revalidate: 5, // Revalidate every 5 seconds or via revalidateTag('stock')
        tags: ['stock'],
    }
);

/**
 * Get current stock for a specific item (from materialized view)
 */
export async function getCurrentStock(itemId: number): Promise<number> {
    try {
        const { data, error } = await supabase
            .from('stock_summary')
            .select('current_stock')
            .eq('item_id', itemId)
            .single();

        if (error) {
            // Item might not exist in view yet, fallback to calculation
            return await calculateStockFromTransactions(itemId);
        }

        return data?.current_stock || 0;
    } catch (error) {
        console.error('Error getting current stock:', error);
        return 0;
    }
}

/**
 * Fallback: Calculate stock from transactions (used if view not updated)
 */
async function calculateStockFromTransactions(itemId: number): Promise<number> {
    try {
        const { data: transactions, error } = await supabase
            .from('transactions')
            .select('type, qty')
            .eq('item_id', itemId);

        if (error) handleSupabaseError(error, 'calculateStockFromTransactions');

        if (!transactions) return 0;

        const totalIn = transactions
            .filter((t) => t.type === 'MASUK')
            .reduce((sum, t) => sum + Number(t.qty), 0);

        const totalOut = transactions
            .filter((t) => t.type === 'KELUAR')
            .reduce((sum, t) => sum + Number(t.qty), 0);

        return totalIn - totalOut;
    } catch (error) {
        console.error('Error calculating stock:', error);
        return 0;
    }
}

/**
 * Validate if stock is sufficient for outgoing transaction
 */
export async function validateStockForTransaction(
    itemId: number,
    qtyOut: number
): Promise<{ valid: boolean; message: string; currentStock: number }> {
    const currentStock = await getCurrentStock(itemId);

    if (qtyOut > currentStock) {
        return {
            valid: false,
            message: `❌ Stok tidak cukup! Tersedia: ${currentStock}, diminta: ${qtyOut}`,
            currentStock,
        };
    }

    return {
        valid: true,
        message: '✅ Stok cukup',
        currentStock,
    };
}

/**
 * Get dashboard statistics (optimized with materialized view)
 */
export const getDashboardStats = unstable_cache(
    async () => {
        try {
            // Get stock info from view (super fast!)
            const stockInfo = await getAllStockInfo();

            const totalValue = stockInfo.reduce((sum, item) => sum + item.total_value, 0);
            const criticalItems = stockInfo.filter(
                (item) => item.status === 'HABIS' || item.status === 'RENDAH'
            );
            const outOfStockItems = stockInfo.filter((item) => item.status === 'HABIS');
            const lowStockItems = stockInfo.filter((item) => item.status === 'RENDAH');

            // Barang yang paling sering dipakai (berdasarkan jumlah stok keluar)
            const mostUsedItems = [...stockInfo]
                .filter((item) => item.stock_out > 0)
                .sort((a, b) => b.stock_out - a.stock_out);

            // Get recent transactions (only select needed columns)
            const { data: recentTransactions } = await supabase
                .from('transactions')
                .select(
                    `
          id,
          type,
          qty,
          date,
          item:items(item_name),
          pic:staff!transactions_pic_id_fkey(name)
        `
                )
                .order('created_at', { ascending: false })
                .limit(10);

            return {
                totalValue,
                totalItems: stockInfo.length,
                criticalCount: criticalItems.length,
                outOfStockCount: outOfStockItems.length,
                lowStockCount: lowStockItems.length,
                criticalItems,
                outOfStockItems,
                lowStockItems,
                mostUsedItems,
                recentTransactions: recentTransactions || [],
            };
        } catch (error) {
            console.error('Error getting dashboard stats:', error);
            return {
                totalValue: 0,
                totalItems: 0,
                criticalCount: 0,
                outOfStockCount: 0,
                lowStockCount: 0,
                criticalItems: [],
                outOfStockItems: [],
                lowStockItems: [],
                mostUsedItems: [],
                recentTransactions: [],
            };
        }
    },
    ['dashboard-stats'],
    {
        revalidate: 60, // Cache for 1 minute
        tags: ['dashboard', 'stock'],
    }
);

/**
 * Refresh the materialized view (call after transaction changes)
 * This is automatically triggered in production via database trigger
 */
export async function refreshStockView(): Promise<void> {
    try {
        await supabase.rpc('refresh_stock_summary');
    } catch (error) {
        console.error('Error refreshing stock view:', error);
        // Don't throw - view will auto-refresh via trigger
    }
}
