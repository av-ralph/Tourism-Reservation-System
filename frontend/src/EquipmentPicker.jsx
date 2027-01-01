import {useState} from 'react'
import './EquipmentPicker.css'

const PAGE_SIZE=8
const quantityError=(item,stock)=>{
 if(!/^[1-9]\d*$/.test(String(item.quantity)))return 'Enter a whole number of at least 1.'
 if(Number(item.quantity)>stock)return `Only ${stock} available for this item.`
 return ''
}

export default function EquipmentPicker({inventory,inventoryStatus,onRetryInventory,items,onChange}){
 const [query,setQuery]=useState('')
 const [category,setCategory]=useState('all')
 const [sort,setSort]=useState('name')
 const [visibleCount,setVisibleCount]=useState(PAGE_SIZE)
 const [pendingAddId,setPendingAddId]=useState('')
 const [pendingQuantity,setPendingQuantity]=useState('1')
 const term=query.trim().toLocaleLowerCase()
 const selectedIds=new Set(items.map(item=>item.id))
 const categories=[...new Set(inventory.map(item=>item.category).filter(Boolean))].sort((a,b)=>a.localeCompare(b))
 const matches=inventory.filter(item=>(category==='all'||item.category===category)&&[item.name,item.category,item.model].some(value=>String(value||'').toLocaleLowerCase().includes(term)))
 const compare=(a,b)=>sort==='stock'?Number(b.quantity)-Number(a.quantity)||a.name.localeCompare(b.name):sort==='name-desc'?b.name.localeCompare(a.name):sort==='category'?a.category.localeCompare(b.category)||a.name.localeCompare(b.name):a.name.localeCompare(b.name)
 const sorted=[...matches].sort(compare)
 const updateQuantity=(id,quantity)=>onChange(items.map(item=>item.id===id?{...item,quantity}:item))
 const beginAdd=item=>{setPendingAddId(item.id);setPendingQuantity('1')}
 const add=item=>{const quantity=Number(pendingQuantity),stock=Number(item.quantity);if(!Number.isSafeInteger(quantity)||quantity<1||quantity>stock)return;onChange([...items,{id:item.id,quantity:String(quantity)}]);setPendingAddId('');setPendingQuantity('1')}
 const remove=id=>onChange(items.filter(item=>item.id!==id))
 const resetLimit=()=>setVisibleCount(PAGE_SIZE)

 return <fieldset className="equipment-fields">
  <legend>Items / Equipment <span className="equipment-optional">Optional</span></legend>
  {inventoryStatus==='loading'?<div className="equipment-state" role="status">Checking available equipment…</div>
   :inventoryStatus==='error'?<div className="equipment-state" role="alert"><p>We couldn’t load the equipment list. You can still request the facility and describe any equipment you need in Purpose / activity.</p><button type="button" className="secondary" onClick={onRetryInventory}>Try Loading Equipment Again</button></div>
   :inventory.length===0?<div className="equipment-state" role="status">No equipment is currently available to select online. If you need items for your activity, describe them above. The laboratory staff will confirm what can be provided.</div>
   :<>
    <p className="field-hint">Need equipment? Search or browse, then tap Add. You can also continue without selecting any.</p>
    {items.length>0&&<section className="equipment-selected" aria-label="Selected equipment">
     <div className="equipment-section-heading"><strong>Your Items</strong><span>{items.length} selected</span></div>
     {items.map(item=>{
      const selected=inventory.find(entry=>entry.id===item.id)
      if(!selected)return null
      const stock=Number(selected.quantity)
      const error=quantityError(item,stock)
      return <div className="equipment-selected-row" key={item.id}>
       <div className="equipment-selected-details"><strong>{selected.name}</strong><small>{selected.category} · Up to {stock} {selected.unit}</small></div>
       <div className="equipment-quantity">
        <label htmlFor={`equipment-quantity-${item.id}`}>Quantity</label>
        <div className="equipment-stepper">
         <button type="button" aria-label={`Decrease quantity for ${selected.name}`} disabled={Number(item.quantity)<=1} onClick={()=>updateQuantity(item.id,String(Number(item.quantity)-1))}>−</button>
         <input id={`equipment-quantity-${item.id}`} type="number" inputMode="numeric" min="1" max={stock} step="1" required value={item.quantity} aria-invalid={Boolean(error)} onChange={event=>updateQuantity(item.id,event.target.value)}/>
         <button type="button" aria-label={`Increase quantity for ${selected.name}`} title={Number(item.quantity)>=stock?'Maximum available quantity reached':undefined} disabled={Number(item.quantity)>=stock||!item.quantity} onClick={()=>updateQuantity(item.id,String(Number(item.quantity)+1))}>+</button>
        </div>
        {Number(item.quantity)===stock&&<small className="equipment-max-note">Maximum available</small>}
        {error&&<small className="equipment-error" role="alert">{error}</small>}
       </div>
       <button type="button" className="equipment-remove" aria-label={`Remove ${selected.name}`} onClick={()=>remove(item.id)}>Remove</button>
      </div>
     })}
    </section>}
    <details className="equipment-browse">
    <summary className="equipment-browse-heading"><strong>Browse Available Items</strong><span>{inventory.length} items <b aria-hidden="true">⌄</b></span></summary>
    <div className="equipment-browse-content">
    <div className="equipment-controls">
     <label>Search<input type="search" value={query} onChange={event=>{setQuery(event.target.value);resetLimit()}} placeholder="Try “toaster” or “kitchen”" autoComplete="off"/></label>
     <label>Category<select value={category} onChange={event=>{setCategory(event.target.value);resetLimit()}}><option value="all">All Categories</option>{categories.map(value=><option key={value} value={value}>{value}</option>)}</select></label>
     <label>Sort<select value={sort} onChange={event=>{setSort(event.target.value);resetLimit()}}><option value="name">Name A–Z</option><option value="name-desc">Name Z–A</option><option value="category">Category</option><option value="stock">Most Available</option></select></label>
    </div>
    <p className="equipment-result-count" role="status">{sorted.length} {sorted.length===1?'item':'items'} found</p>
    {sorted.length?<div className="equipment-results">
     {sorted.slice(0,visibleCount).map(item=><div className={'equipment-result'+(pendingAddId===item.id?' equipment-result-pending':'')} key={item.id}>
      <div><strong>{item.name}</strong><small>{item.category}{item.model&&item.model!=='N/A'?` · ${item.model}`:''}</small><span>{item.quantity} {item.unit} available</span></div>
      {selectedIds.has(item.id)?<button type="button" className="equipment-added" disabled aria-label={`${item.name} added`}>✓ Added</button>:pendingAddId===item.id?<div className="equipment-add-controls"><label>Quantity <span>Max {item.quantity} {item.unit}</span><input type="number" inputMode="numeric" min="1" max={item.quantity} step="1" value={pendingQuantity} autoFocus aria-label={`Quantity of ${item.name} to add`} onChange={event=>setPendingQuantity(event.target.value)}/></label><button type="button" className="secondary" disabled={!/^[1-9]\d*$/.test(pendingQuantity)||Number(pendingQuantity)>Number(item.quantity)} onClick={()=>add(item)}>Add item</button><button type="button" className="equipment-add-cancel" onClick={()=>setPendingAddId('')}>Cancel</button></div>:<button type="button" className="secondary" aria-label={`Choose quantity and add ${item.name}`} onClick={()=>beginAdd(item)}>+ Add</button>}
     </div>)}
    </div>:<p className="equipment-no-match">No items match. Try another search or category.</p>}
    {visibleCount<sorted.length&&<button type="button" className="equipment-more secondary" onClick={()=>setVisibleCount(count=>count+PAGE_SIZE)}>Show More Items</button>}
    </div>
    </details>
   </>}
 </fieldset>
}
